// Oracle for client/common/comment-box.ts:
//   `client.common.comment-box`: untrusted-frame postMessage validation (`askOf` bounds/anchors/cards/null),
//   `ergaFrames.from` trust boundary, `erga-comment-op` narrow bridge (`on()` gate, list/resolve/reopen),
//   shadow-DOM textarea/button/keyboard/mousedown lifecycle, add/reply/edit RPC & answered/error paths,
//   frame clipping, visibility, rAF loop coalescing, and height reporting.
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts.

import { mountCommentBox } from "../../../client/common/comment-box.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

async function flush(ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

function makeStubGlobals(keys: readonly string[]) {
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  return {
    set: (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }),
    restore: () => {
      for (const k of keys) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

interface Ev {
  type: string;
  target?: BoxEl | null;
  key?: string;
  shiftKey?: boolean;
  isComposing?: boolean;
  data?: unknown;
  detail?: unknown;
  source?: unknown;
  defaultPrevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

class BoxEl {
  tag: string;
  id = "";
  value = "";
  placeholder = "";
  hidden = false;
  readOnly = false;
  focused = false;
  offsetLeft = 0;
  offsetWidth = 800;
  offsetHeight = 36;
  scrollHeight = 40;
  selStart = 0;
  selEnd = 0;
  rect = { left: 10, top: 20, right: 810, bottom: 620, width: 800, height: 600 };
  visible = true;
  lastVisArg: unknown = null;
  shadowMode = "";
  parentElement: BoxEl | null = null;
  children: BoxEl[] = [];
  attrs = new Map<string, string>();
  classes = new Set<string>();
  listeners = new Map<string, ((e: Ev) => void)[]>();
  style: Record<string, string> = {};
  shadowRoot: BoxEl | null = null;
  activeElement: BoxEl | null = null;
  private _innerHTML = "";
  classList: {
    contains: (c: string) => boolean;
    toggle: (c: string, force?: boolean) => boolean;
  };

  constructor(tag: string) {
    this.tag = tag.toLowerCase();
    this.classList = {
      contains: (c) => this.classes.has(c),
      toggle: (c, f) => {
        const next = f === undefined ? !this.classes.has(c) : !!f;
        if (next) this.classes.add(c);
        else this.classes.delete(c);
        return next;
      },
    };
  }

  set className(v: string) {
    this.classes = new Set(v.split(/\s+/).filter(Boolean));
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v: string) {
    this._innerHTML = v;
    if (v.includes('id="box"') && v.includes("<textarea")) {
      const c = new BoxEl("div");
      c.id = "c";
      const box = new BoxEl("div");
      box.id = "box";
      box.className = "reply";
      box.hidden = true;
      const area = new BoxEl("textarea");
      const btn = new BoxEl("button");
      btn.className = "go";
      box.append(area, btn);
      c.append(box);
      this.replaceChildren(c);
    }
  }
  get previousElementSibling(): BoxEl | null {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i > 0 ? (this.parentElement.children[i - 1] ?? null) : null;
  }
  attachShadow(o: { mode: string }) {
    this.shadowMode = o.mode;
    this.shadowRoot = new BoxEl("shadow");
    return this.shadowRoot;
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  append(...nodes: BoxEl[]) {
    for (const n of nodes) {
      n.remove();
      n.parentElement = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: BoxEl[]) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    const i = this.parentElement.children.indexOf(this);
    if (i >= 0) this.parentElement.children.splice(i, 1);
    this.parentElement = null;
  }
  after(...nodes: BoxEl[]) {
    const p = this.parentElement;
    if (!p) return;
    for (const n of nodes) {
      n.remove();
      const i = p.children.indexOf(this);
      p.children.splice(i + 1, 0, n);
      n.parentElement = p;
    }
  }
  getBoundingClientRect() {
    return this.rect;
  }
  checkVisibility(opts?: unknown) {
    this.lastVisArg = opts ?? null;
    return this.visible;
  }
  focus() {
    this.focused = true;
  }
  setSelectionRange(s: number, e: number) {
    this.selStart = s;
    this.selEnd = e;
  }
  descendants(): BoxEl[] {
    const out: BoxEl[] = [];
    const walk = (n: BoxEl) => {
      for (const c of n.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(tag: string): BoxEl | null {
    return this.descendants().find((d) => d.tag == tag) ?? null;
  }
  getElementById(id: string): BoxEl | null {
    return this.descendants().find((d) => d.id == id) ?? null;
  }
  addEventListener(type: string, fn: (e: Ev) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, init: Partial<Ev> = {}): Ev {
    const ev: Ev = {
      type,
      target: this,
      defaultPrevented: false,
      stopped: false,
      preventDefault() {
        ev.defaultPrevented = true;
      },
      stopPropagation() {
        ev.stopped = true;
      },
      ...init,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    return ev;
  }
}

async function runCommentBoxCheck(): Promise<string[]> {
  const bad: string[] = [];
  const body = new BoxEl("body");
  const frame = new BoxEl("iframe");
  frame.offsetLeft = 5;
  frame.offsetWidth = 700;
  frame.rect = { left: 20, top: 40, right: 820, bottom: 640, width: 800, height: 600 };
  body.append(frame);
  const winEl = new BoxEl("window");
  const sentToFrame: Record<string, unknown>[] = [];
  const rafs: (() => void)[] = [];
  let activeFrame: BoxEl = frame;
  let enabled = true;
  let agentBusy = true;
  const toolCalls: { tool: string; body: Record<string, unknown> }[] = [];
  let toolResponder: (tool: string, body: Record<string, unknown>) => Promise<Response> = async () =>
    new Response(JSON.stringify({ result: { thread: "t1", agent: { status: "started" } } }), { status: 200 });

  const stubs = makeStubGlobals([
    "document",
    "window",
    "location",
    "innerWidth",
    "innerHeight",
    "ergaFrames",
    "addEventListener",
    "requestAnimationFrame",
    "fetch",
  ]);
  stubs.set("document", { body, createElement: (t: string) => new BoxEl(t) });
  stubs.set("window", {
    get ergaAgentPanel() {
      return { busy: agentBusy };
    },
  });
  stubs.set("location", { origin: "https://erga.example.com", pathname: "/alice/doc", search: "" });
  stubs.set("innerWidth", 1000);
  stubs.set("innerHeight", 800);
  stubs.set("addEventListener", (t: string, fn: (e: Ev) => void) => winEl.addEventListener(t, fn));
  stubs.set("requestAnimationFrame", (fn: () => void) => (rafs.push(fn), rafs.length));
  stubs.set("ergaFrames", {
    get frame() {
      return activeFrame;
    },
    from: (e: Ev) => e.source === "trusted-frame",
    send: (m: Record<string, unknown>) => sentToFrame.push(m),
    scale: () => 1.5,
  });
  stubs.set("fetch", async (url: string, init?: RequestInit) => {
    const tool = String(url).split("/").pop()!.split("?")[0]!;
    const bodyObj = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    toolCalls.push({ tool, body: bodyObj });
    return toolResponder(tool, bodyObj);
  });

  try {
    mountCommentBox(
      "doc-9",
      () => "notes.html",
      () => enabled
    );
    const host = body.querySelector("erga-comment-box")!;
    const sr = host.shadowRoot!;
    const look = sr.getElementById("c")!;
    const box = sr.getElementById("box")!;
    const area = box.querySelector("textarea")!;
    const goBtn = box.querySelector("button")!;

    // 1) Untrusted frame, undecodable message, non-comment message, and invalid askOf payloads are all rejected!
    const maxStart = "s".repeat(1000);
    const validAdd = {
      type: "erga-comment-box",
      box: {
        card: "",
        act: "add",
        anchor: { start: maxStart, end: "p2", quote: "" },
        place: { x: 10, y: 20, w: 3000 }, // w clamped to 2000
        dark: true,
        focus: true,
      },
    };
    winEl.dispatch("message", { source: "evil-frame", data: validAdd });
    winEl.dispatch("message", { source: "trusted-frame", data: { type: "unknown-msg" } });
    winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-hash", hash: "#a", push: false } });
    for (const badBox of [
      "nope",
      123,
      { card: "", act: "add", anchor: { start: "a", end: "b", quote: "" }, place: { x: "1", y: 2, w: 100 } },
      { card: "", act: "add", anchor: { start: "a", end: "b", quote: "" }, place: { x: 1, y: 2, w: 0 } },
      { card: "", act: "add", anchor: { start: "a", end: "b", quote: "" }, place: { x: 1e6, y: 2, w: 100 } },
      { card: "", act: "add", anchor: { start: "a", end: "b", quote: "" }, place: { x: Number.NaN, y: 2, w: 100 } },
      { card: "nonempty", act: "add", anchor: { start: "a", end: "b", quote: "" }, place: { x: 1, y: 2, w: 100 } },
      { card: "", act: "add", anchor: { start: "", end: "b", quote: "" }, place: { x: 1, y: 2, w: 100 } },
      { card: "", act: "add", anchor: { start: "s".repeat(1001), end: "b", quote: "" }, place: { x: 1, y: 2, w: 100 } },
      { card: "", act: "add", anchor: { start: 123, end: "b", quote: "" }, place: { x: 1, y: 2, w: 100 } },
      { card: "t1", act: "reply", thread: "t2", place: { x: 1, y: 2, w: 100 } },
      { card: "t1", act: "reply", thread: "t".repeat(101), place: { x: 1, y: 2, w: 100 } },
      { card: "wrong", act: "edit", comment: "c1", place: { x: 1, y: 2, w: 100 } },
      { card: "e:", act: "edit", comment: "", place: { x: 1, y: 2, w: 100 } },
      { card: "t1", act: "other", thread: "t1", place: { x: 1, y: 2, w: 100 } },
    ]) {
      winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-comment-box", box: badBox } });
    }
    const rejectedBad = box.hidden;

    // 2) Valid "add" opens box, checks shadowMode, visibilityProperty:true, rAF coalescing, dark/focus/clip/height,
    //    and sending verifies exact tool payload AND erga-comment-sent with thread/agent/busy!
    winEl.dispatch("message", { source: "trusted-frame", data: validAdd });
    // Second identical message while rAF is already queued must NOT schedule a second rAF!
    winEl.dispatch("message", { source: "trusted-frame", data: validAdd });
    const rafCoalesced = rafs.length;
    const addSnap = [
      host.shadowMode,
      box.hidden,
      look.classList.contains("dark"),
      area.placeholder,
      area.getAttribute("aria-label"),
      area.focused,
      box.style.left,
      box.style.top,
      box.style.width,
      host.style.clipPath,
      host.style.visibility,
      frame.lastVisArg,
      sentToFrame.filter((m) => m.type == "erga-comment-height"),
    ];

    frame.visible = false;
    rafs.splice(0).forEach((fn) => fn());
    const hiddenFrameVis = host.style.visibility;
    const rafRescheduled = rafs.length;
    frame.visible = true;
    const heightMsgsAfterRedraw = sentToFrame.filter((m) => m.type == "erga-comment-height").length;

    // box: null closes an open box; re-open with add, send via Enter, check answered message with agent & busy=true!
    winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-comment-box", box: null } });
    const closedByNull = box.hidden;
    winEl.dispatch("message", { source: "trusted-frame", data: validAdd });
    // erga-hello also closes open box!
    winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-hello" } });
    const closedByHello = box.hidden;
    winEl.dispatch("message", { source: "trusted-frame", data: validAdd });

    area.value = "  Hello comment  ";
    area.scrollHeight = 250;
    area.dispatch("input");
    const growSnap = [area.style.height, box.classList.contains("has")];
    const mdBtn = box.dispatch("mousedown", { target: goBtn });
    const mdArea = box.dispatch("mousedown", { target: area });
    const kdCompose = sr.dispatch("keydown", { key: "Enter", isComposing: true });
    const kdShift = sr.dispatch("keydown", { key: "Enter", shiftKey: true });
    const callsBeforeEnter = toolCalls.length;
    const kdEnter = sr.dispatch("keydown", { key: "Enter" });
    await flush();
    const addCall = toolCalls.at(-1);
    const addSentEvent = sentToFrame.find((m) => m.type == "erga-comment-answered");

    checkEq(
      bad,
      "comment-box-add-clip-grow-and-keys",
      [
        rejectedBad,
        rafCoalesced,
        rafRescheduled,
        closedByNull,
        closedByHello,
        addSnap,
        hiddenFrameVis,
        heightMsgsAfterRedraw,
        growSnap,
        [mdBtn.defaultPrevented, mdArea.defaultPrevented],
        [kdCompose.stopped, kdShift.defaultPrevented, callsBeforeEnter],
        [kdEnter.defaultPrevented, addCall, addSentEvent],
      ],
      [
        true,
        1,
        1,
        true,
        true,
        [
          "open",
          false,
          true,
          "Comment",
          "Comment",
          true,
          "35px",
          "70px",
          "3000px",
          "inset(40px 295px 160px 20px)",
          "",
          { visibilityProperty: true },
          [{ type: "erga-comment-height", card: "", height: 36 }],
        ],
        "hidden",
        1,
        ["160px", true],
        [true, false],
        [true, false, 0],
        [
          true,
          {
            tool: "comment",
            body: {
              document: "doc-9",
              action: "add",
              page: "notes.html",
              anchor: { start: maxStart, end: "p2", quote: "" },
              text: "Hello comment",
            },
          },
          { type: "erga-comment-answered", card: "", action: "add", thread: "t1", agent: { status: "started" } },
        ],
      ]
    );

    // 3) Reply (check exact payload, failed send, then successful send with no agent & thread=null & busy=false),
    //    Escape with activeElement != area does NOT focus frame, activeElement == area DOES focus frame!
    const frame2 = new BoxEl("iframe");
    frame2.rect = frame.rect;
    frame2.offsetLeft = 5;
    frame2.offsetWidth = 700;
    body.append(frame2);
    activeFrame = frame2;
    const thread100 = "t".repeat(100);
    winEl.dispatch("message", {
      source: "trusted-frame",
      data: {
        type: "erga-comment-box",
        box: { card: thread100, act: "reply", thread: thread100, place: { x: 0, y: 0, w: 200 }, focus: false },
      },
    });
    const hostReattached = host.previousElementSibling === frame2;
    toolResponder = async () => new Response(JSON.stringify({ error: "No permission" }), { status: 403 });
    area.value = "My reply";
    goBtn.dispatch("click");
    await flush();
    const replyCall = toolCalls.at(-1);
    const replyFailedMsg = sentToFrame.find((m) => m.type == "erga-comment-failed");

    // Escape when activeElement != area does NOT focus frame2
    sr.activeElement = null;
    sr.dispatch("keydown", { key: "Escape" });
    const focusedWhenNotActive = frame2.focused;

    // Re-open reply, send with empty response (no thread, no agent, busy=false), and fire erga:agent-turn-end while in flight!
    agentBusy = false;
    let releaseReply!: () => void;
    const replyGate = new Promise<void>((r) => (releaseReply = r));
    toolResponder = async () => {
      await replyGate;
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    };
    winEl.dispatch("message", {
      source: "trusted-frame",
      data: { type: "erga-comment-box", box: { card: "t1", act: "reply", thread: "t1", place: { x: 0, y: 0, w: 200 }, focus: false } },
    });
    area.value = "Second reply";
    goBtn.dispatch("click");
    winEl.dispatch("erga:agent-turn-end", { detail: "done-fast" });
    releaseReply();
    await flush();
    const replySentEvent = sentToFrame.filter((m) => m.type == "erga-comment-answered").at(-1);
    const turnEmittedWhenIdle = sentToFrame.some((m) => m.type == "erga-comment-turn" && m.why == "done-fast");

    winEl.dispatch("message", {
      source: "trusted-frame",
      data: { type: "erga-comment-box", box: { card: "t1", act: "reply", thread: "t1", place: { x: 0, y: 0, w: 200 }, focus: true } },
    });
    sr.activeElement = area;
    const escEv = sr.dispatch("keydown", { key: "Escape" });
    const focusedFrameOnEsc = frame2.focused;

    // 4) Edit: loads text from server via `comments`, edits via `comment`; also test gone comment & read error!
    toolResponder = async (tool) => {
      if (tool == "comments")
        return new Response(JSON.stringify({ result: { threads: [{ comments: [{ id: "c1", text: "Server text" }] }] } }), { status: 200 });
      return new Response(JSON.stringify({ result: { thread: "t1" } }), { status: 200 });
    };
    winEl.dispatch("message", {
      source: "trusted-frame",
      data: { type: "erga-comment-box", box: { card: "e:c1", act: "edit", comment: "c1", place: { x: 0, y: 0, w: 200 }, focus: true } },
    });
    const busyBeforeLoad = [area.readOnly, box.classList.contains("busy")];
    await flush();
    winEl.dispatch("message", {
      source: "trusted-frame",
      data: { type: "erga-comment-box", box: { card: "e:c1", act: "edit", comment: "c1", place: { x: 0, y: 0, w: 200 }, focus: true } },
    });
    const loadedEditSnap = [area.value, area.selStart, area.selEnd, area.readOnly];
    area.value = "Edited text";
    goBtn.dispatch("click");
    await flush();
    const editCall = toolCalls.at(-1);

    toolResponder = async () => new Response(JSON.stringify({ result: { threads: [] } }), { status: 200 });
    winEl.dispatch("message", {
      source: "trusted-frame",
      data: { type: "erga-comment-box", box: { card: "e:gone", act: "edit", comment: "gone", place: { x: 0, y: 0, w: 200 } } },
    });
    await flush();
    const goneMsg = sentToFrame.at(-1);
    toolResponder = async () => new Response(JSON.stringify({ error: "Read failed" }), { status: 500 });
    winEl.dispatch("message", {
      source: "trusted-frame",
      data: { type: "erga-comment-box", box: { card: "e:err", act: "edit", comment: "err", place: { x: 0, y: 0, w: 200 } } },
    });
    await flush();
    const readErrMsg = sentToFrame.at(-1);

    winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-nav", path: "other.html" } });
    const hiddenAfterNav = box.hidden;
    winEl.dispatch("erga:agent-turn-end", { detail: "stopped" });

    // 5) erga-comment-op narrow bridge: list, resolve, reopen, error, AND refused when on() == false!
    toolResponder = async (tool) =>
      tool == "comments"
        ? new Response(JSON.stringify({ result: { threads: [{ id: "t9" }] } }), { status: 200 })
        : new Response(JSON.stringify({ result: { ok: true } }), { status: 200 });
    winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-comment-op", id: 1, op: "list" } });
    winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-comment-op", id: 2, op: "resolve", thread: "t9" } });
    await flush();
    const resolveCall = toolCalls.at(-1);
    toolResponder = async () => new Response(JSON.stringify({ error: "Denied" }), { status: 403 });
    winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-comment-op", id: 3, op: "reopen", thread: "t9" } });
    await flush();

    enabled = false;
    winEl.dispatch("message", { source: "trusted-frame", data: { type: "erga-comment-op", id: 4, op: "list" } });
    winEl.dispatch("message", { source: "trusted-frame", data: validAdd });
    const closedWhenOff = [box.hidden, look.classList.contains("dark")];
    const opAnswers = sentToFrame.filter((m) => m.type == "erga-comment-op-answer");

    checkEq(
      bad,
      "comment-box-reply-edit-nav-and-op-bridge",
      [
        hostReattached,
        replyCall,
        replyFailedMsg?.message,
        focusedWhenNotActive,
        replySentEvent,
        turnEmittedWhenIdle,
        escEv.defaultPrevented,
        focusedFrameOnEsc,
        busyBeforeLoad,
        loadedEditSnap,
        editCall,
        goneMsg,
        readErrMsg,
        hiddenAfterNav,
        resolveCall,
        closedWhenOff,
        opAnswers,
      ],
      [
        true,
        { tool: "comment", body: { document: "doc-9", action: "reply", thread: thread100, text: "My reply" } },
        "No permission",
        false,
        { type: "erga-comment-answered", card: "t1", action: "reply", thread: null },
        true,
        true,
        true,
        [true, true],
        ["Server text", 11, 11, false],
        { tool: "comment", body: { document: "doc-9", action: "edit", comment: "c1", text: "Edited text" } },
        { type: "erga-comment-failed", card: "e:gone", action: "edit", message: "The comment is gone." },
        { type: "erga-comment-failed", card: "e:err", action: "edit", message: "Read failed" },
        true,
        { tool: "comment", body: { document: "doc-9", action: "resolve", thread: "t9" } },
        [true, false],
        [
          { type: "erga-comment-op-answer", id: 1, ok: true, result: { threads: [{ id: "t9" }] } },
          { type: "erga-comment-op-answer", id: 2, ok: true, result: { ok: true } },
          { type: "erga-comment-op-answer", id: 3, ok: false, error: "Denied" },
          { type: "erga-comment-op-answer", id: 4, ok: false, error: "Comments are not open." },
        ],
      ]
    );
  } finally {
    stubs.restore();
  }
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "client.common.comment-box",
  owns: ["client/common/comment-box.ts"],
  law: {
    id: "client.common.comment-box.law",
    statement:
      "mountCommentBox enforces ergaFrames.from trust and askOf bounds/card validation, gates erga-comment-op and box opening on on(), executes add/reply/edit via session runTool, manages focus/clipping/rAF/height reporting, and closes on navigation.",
    authority: "client/common/comment-box.ts",
  },
  histories: { fixed: [{ name: "comment-box-full-lifecycle", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runCommentBoxCheck()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.common.comment-box.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-untrusted-frame-opening-comment-box",
      law: "client.common.comment-box.law",
      difference: /comment-box-add-clip-grow-and-keys/,
      history: "comment-box-full-lifecycle",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["comment-box-add-clip-grow-and-keys: untrusted opened"] } : o)),
    },
  ],
  determinism: true,
});
