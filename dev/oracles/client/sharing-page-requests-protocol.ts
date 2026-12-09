// Oracles for client/shell/sharing.ts and client/shell/page-requests.ts:
//   1. `client.shell.sharing`: owner vs non-owner gating, `erga-gated` label rewrite, 2 s reread throttle & retry on
//      failure, open/close/accessChanged, clipboard success (`showCopied` + focus restoration) vs failure (`tell`), and `.no-link`.
//   2. `client.shell.page-requests`: `problemShown` & `__ergaLiveTake` console capture, `lineFor` live-bar formatting &
//      4 s timer, `console` merge, `inspect` editor-tab fact & 20 s timeout, tab ranking (2/1/0), and `declined` reporting.
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts.

import type { Shell } from "../../../client/shell/shell.ts";
import type { LiveRequest } from "../../../shared/live-page.ts";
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
  target?: ShellEl | null;
  data?: unknown;
  origin?: string;
  source?: unknown;
  defaultPrevented: boolean;
  preventDefault(): void;
}

const toKebab = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

class ShellEl {
  tag: string;
  id = "";
  name = "";
  value = "";
  textContent = "";
  hidden = false;
  focused = false;
  parentElement: ShellEl | null = null;
  children: ShellEl[] = [];
  attrs = new Map<string, string>();
  classes = new Set<string>();
  listeners = new Map<string, ((e: Ev) => void)[]>();
  style: Record<string, unknown> = { setProperty() {} };
  contentWindow: { postMessage: (msg: unknown, targetOrigin: string) => void } | null = null;
  dataset: Record<string, string | undefined>;
  classList: {
    contains: (c: string) => boolean;
    add: (...cs: string[]) => void;
    remove: (...cs: string[]) => void;
    toggle: (c: string, force?: boolean) => boolean;
  };

  constructor(tag: string) {
    this.tag = tag.toLowerCase();
    this.dataset = new Proxy({} as Record<string, string | undefined>, {
      get: (_, p) => (typeof p == "string" ? this.attrs.get(`data-${toKebab(p)}`) : undefined),
      set: (_, p, v) => {
        if (typeof p == "string") {
          if (v === undefined) this.attrs.delete(`data-${toKebab(p)}`);
          else this.attrs.set(`data-${toKebab(p)}`, String(v));
        }
        return true;
      },
    });
    this.classList = {
      contains: (c) => this.classes.has(c),
      add: (...cs) => cs.forEach((c) => c && this.classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this.classes.delete(c)),
      toggle: (c, f) => {
        const next = f === undefined ? !this.classes.has(c) : !!f;
        if (next) this.classes.add(c);
        else this.classes.delete(c);
        return next;
      },
    };
  }

  get className() {
    return [...this.classes].join(" ");
  }
  set className(v: string) {
    this.classes = new Set(v.split(/\s+/).filter(Boolean));
  }
  get content() {
    return this.attrs.get("content") ?? "";
  }
  get elements() {
    return { namedItem: (n: string) => this.descendants().find((d) => d.name == n) ?? null };
  }
  getAttribute(k: string): string | null {
    if (k == "id") return this.id || null;
    if (k == "name") return this.name || null;
    return this.attrs.get(k) ?? null;
  }
  setAttribute(k: string, v: string) {
    if (k == "id") this.id = v;
    else if (k == "name") this.name = v;
    this.attrs.set(k, String(v));
  }
  append(...nodes: ShellEl[]) {
    for (const n of nodes) {
      n.remove();
      n.parentElement = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: ShellEl[]) {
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
  focus() {
    this.focused = true;
  }
  reset() {}
  descendants(): ShellEl[] {
    const out: ShellEl[] = [];
    const walk = (n: ShellEl) => {
      for (const c of n.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  matches(sel: string): boolean {
    let rest = sel.trim();
    const t = /^[a-z0-9-]+/i.exec(rest);
    if (t) {
      if (this.tag != t[0].toLowerCase()) return false;
      rest = rest.slice(t[0].length);
    }
    while (rest.length) {
      if (rest.startsWith(".")) {
        const m = /^\.([a-z0-9_-]+)/i.exec(rest)!;
        if (!this.classes.has(m[1]!)) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith("#")) {
        const m = /^#([a-z0-9_-]+)/i.exec(rest)!;
        if (this.id != m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest.startsWith("[")) {
        const m = /^\[([a-z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/i.exec(rest)!;
        const got = this.getAttribute(m[1]!);
        const want = m[2] ?? m[3] ?? m[4];
        if (want === undefined ? got === null : got !== want) return false;
        rest = rest.slice(m[0].length);
      } else return false;
    }
    return true;
  }
  closest(sel: string): ShellEl | null {
    let cur: ShellEl | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel: string): ShellEl[] {
    const parts = sel.trim().split(/\s+/);
    let cur: ShellEl[] = [this];
    for (const tok of parts) {
      const next: ShellEl[] = [];
      for (const b of cur) for (const d of b.descendants()) if (d.matches(tok) && !next.includes(d)) next.push(d);
      cur = next;
    }
    return cur;
  }
  querySelector(sel: string): ShellEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  getElementById(id: string): ShellEl | null {
    return this.descendants().find((d) => d.id == id) ?? null;
  }
  addEventListener(type: string, fn: (e: Ev) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: Ev) => void) {
    const list = this.listeners.get(type);
    if (list)
      this.listeners.set(
        type,
        list.filter((f) => f != fn)
      );
  }
  dispatch(type: string, init: Partial<Ev> = {}): Ev {
    const ev: Ev = {
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() {
        ev.defaultPrevented = true;
      },
      ...init,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    return ev;
  }
}

class FakeIframe extends ShellEl {
  constructor() {
    super("iframe");
  }
}

function mk(
  tag: string,
  props: { id?: string; className?: string; name?: string; attrs?: Record<string, string>; hidden?: boolean; text?: string } = {},
  kids: ShellEl[] = []
): ShellEl {
  const n = new ShellEl(tag);
  if (props.id) n.id = props.id;
  if (props.className) n.className = props.className;
  if (props.name) n.name = props.name;
  if (props.hidden !== undefined) n.hidden = props.hidden;
  if (props.text !== undefined) n.textContent = props.text;
  if (props.attrs) for (const [k, v] of Object.entries(props.attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
}

// ============================================================================
// Law 1: client/shell/sharing.ts
// ============================================================================

let sharingSeq = 0;

async function runSharingCheck(): Promise<string[]> {
  const bad: string[] = [];
  const docId = `d-share-${++sharingSeq}`;
  const origDateNow = Date.now;
  let now = 100_000;
  Date.now = () => now;

  function makeSharingDom(opts: { shareMeta: boolean; gatedMeta: boolean }) {
    const docRoot = new ShellEl("document");
    const head = new ShellEl("head");
    const body = new ShellEl("body");
    if (opts.shareMeta) head.append(mk("meta", { attrs: { name: "erga-share", content: "1" } }));
    if (opts.gatedMeta) head.append(mk("meta", { attrs: { name: "erga-gated", content: "1" } }));
    const shareBtn = mk("button", { id: "btn-share" });
    const anyoneRow = mk("div", { className: "sharing-anyone" }, [
      mk("label", { attrs: { for: "sharing-anyone" }, text: "Anyone with the link" }),
      mk("select", { id: "sharing-anyone" }),
    ]);
    const people = mk("ul", { id: "sharing-list" });
    const addForm = mk("form", { id: "sharing-add" }, [mk("input", { name: "who" }), mk("select", { name: "role" })]);
    const status = mk("p", { id: "sharing-status" });
    const copyBtn = mk("button", { id: "sharing-copy", text: "Copy link" });
    const sharing = mk("div", { id: "sharing", hidden: true }, [anyoneRow, people, addForm, status, copyBtn]);
    const prevBtn = mk("button", { id: "prev-focus" });
    body.append(shareBtn, sharing, prevBtn);
    docRoot.append(head, body);
    return { docRoot, body, shareBtn, anyoneRow, people, status, copyBtn, sharing, prevBtn };
  }

  const stubs = makeStubGlobals([
    "document",
    "window",
    "location",
    "navigator",
    "HTMLIFrameElement",
    "fetch",
    "setTimeout",
    "clearTimeout",
  ]);
  stubs.set("HTMLIFrameElement", FakeIframe);

  try {
    // 1) Non-owner + gated instance: label rewritten, button disabled with tip, click ignored, accessChanged no-op, fallback setTimeout!
    {
      const d = makeSharingDom({ shareMeta: false, gatedMeta: true });
      const openedCards: string[] = [];
      let readCalls = 0;
      const timers: (() => void)[] = [];
      stubs.set("document", {
        body: d.body,
        activeElement: null,
        getElementById: (id: string) => d.docRoot.getElementById(id),
        querySelector: (s: string) => d.docRoot.querySelector(s),
        createElement: (t: string) => new ShellEl(t),
      });
      stubs.set("window", {}); // no requestIdleCallback -> uses setTimeout fallback
      stubs.set("location", { origin: "https://erga.example.com", pathname: "/alice/doc", search: "" });
      stubs.set("navigator", { clipboard: { writeText: async () => {} } });
      stubs.set("fetch", async () => {
        readCalls++;
        return new Response(JSON.stringify({ result: { access: { permissions: [], publicSharing: true } } }), { status: 200 });
      });
      stubs.set("setTimeout", (fn: () => void) => (timers.push(fn), timers.length));
      stubs.set("clearTimeout", () => {});

      const shell = {
        docId,
        me: { user: "bob" },
        docName: { address: "/alice/doc" },
        chrome: { cardOpened: (c: string) => openedCards.push(c) },
        page: { focus() {} },
      } as unknown as Shell;
      const { mountSharing } = await import("../../../client/shell/sharing.ts");
      const api = mountSharing(shell);
      timers.splice(0).forEach((fn) => fn());
      d.shareBtn.dispatch("click");
      const stayedHiddenOnClick = d.sharing.hidden;
      api.toggleSharing(true);
      api.accessChanged();
      api.toggleSharing(); // no-arg toggle closes it back!
      await flush();

      checkEq(
        bad,
        "non-owner-and-gated-label",
        [
          d.anyoneRow.querySelector("label")!.textContent,
          d.shareBtn.getAttribute("aria-disabled"),
          d.shareBtn.dataset.tip,
          d.shareBtn.getAttribute("aria-label"),
          stayedHiddenOnClick,
          d.sharing.hidden,
          openedCards,
          readCalls,
        ],
        [
          "Anyone who can sign in to this server, with the link",
          "true",
          "Only the owner can share",
          "Share: only the document's owner can share it",
          true,
          true,
          ["sharing"],
          0,
        ]
      );
    }

    // 2) Owner: idle reread, 2000ms boundary throttle, retry on failure, publicSharing `.no-link`, clipboard fallback vs copy + focus restore (prevBtn, body, iframe)!
    {
      const d = makeSharingDom({ shareMeta: true, gatedMeta: false });
      const openedCards: string[] = [];
      let pageFocused = 0;
      let readCalls = 0;
      let failRead = false;
      let publicSharing = false;
      let clipOk = false;
      const copied: string[] = [];
      const timeouts: (() => void)[] = [];
      const idleCbs: (() => void)[] = [];
      const docObj = {
        body: d.body,
        activeElement: d.prevBtn as ShellEl | null,
        getElementById: (id: string) => d.docRoot.getElementById(id),
        querySelector: (s: string) => d.docRoot.querySelector(s),
        createElement: (t: string) => new ShellEl(t),
      };
      stubs.set("document", docObj);
      stubs.set("window", { requestIdleCallback: (fn: () => void) => idleCbs.push(fn) });
      stubs.set("location", { origin: "https://erga.example.com", pathname: "/fallback/path", search: "" });
      stubs.set("navigator", {
        clipboard: {
          writeText: async (u: string) => {
            if (!clipOk) throw new Error("denied");
            copied.push(u);
          },
        },
      });
      stubs.set("fetch", async () => {
        readCalls++;
        if (failRead) return new Response(JSON.stringify({ error: "offline" }), { status: 503 });
        return new Response(
          JSON.stringify({
            result: { access: { permissions: [{ login: "alice", role: "owner", granted: null }], publicSharing } },
          }),
          { status: 200 }
        );
      });
      stubs.set("setTimeout", (fn: () => void) => (timeouts.push(fn), timeouts.length));
      stubs.set("clearTimeout", () => {});

      const shell = {
        docId,
        me: { user: "alice" },
        docName: { address: "/alice/my-doc" } as { address: string } | null,
        chrome: { cardOpened: (c: string) => openedCards.push(c) },
        page: {
          focus() {
            pageFocused++;
          },
        },
      };
      const { mountSharing } = await import("../../../client/shell/sharing.ts");
      const api = mountSharing(shell as unknown as Shell);
      idleCbs.forEach((fn) => fn());
      await flush();
      // 1999ms still throttled!
      now += 1999;
      d.shareBtn.dispatch("pointerenter");
      await flush();
      api.toggleSharing(true);
      const rowHasShareGrid = d.people.querySelector(".share-grid") != null;
      const afterThrottled = [readCalls, d.anyoneRow.classList.contains("no-link"), rowHasShareGrid];
      api.toggleSharing(false);

      // +1ms reaches exact 2000ms -> fires read, fails -> resets readAt=0 so immediate focus retries!
      now += 1;
      failRead = true;
      d.shareBtn.dispatch("pointerenter");
      await flush();
      failRead = false;
      publicSharing = true;
      d.shareBtn.dispatch("focus");
      await flush();
      api.toggleSharing(true);
      const afterRetryOk = [readCalls, d.anyoneRow.classList.contains("no-link")];
      api.toggleSharing(false);

      const readsBeforeHiddenAcc = readCalls;
      api.accessChanged();
      await flush();
      const hiddenAccSkipped = readCalls == readsBeforeHiddenAcc;
      now += 2000;
      d.shareBtn.dispatch("click");
      await flush();
      const openSnap = [d.sharing.hidden, d.shareBtn.getAttribute("aria-expanded"), openedCards.length];
      const readsBeforeOpenAcc = readCalls;
      api.accessChanged();
      await flush();
      const openAccFetched = readCalls > readsBeforeOpenAcc;

      // Copy link fails -> list.tell(url) puts URL in status and keeps card open!
      d.copyBtn.dispatch("click");
      await flush();
      const copyFailSnap = [d.sharing.hidden, d.status.textContent];

      // Copy link succeeds -> showCopied runs closeAfterCopy -> closes card & restores focus to prevBtn!
      clipOk = true;
      d.copyBtn.dispatch("click");
      await flush();
      timeouts.splice(0).forEach((fn) => fn());
      const copyOkPrevFocus = [copied[0], d.sharing.hidden, d.shareBtn.getAttribute("aria-expanded"), d.prevBtn.focused];

      // Copy with focusBefore == document.body -> restores focus to shell.page!
      docObj.activeElement = d.body;
      api.toggleSharing(true);
      d.copyBtn.dispatch("click");
      await flush();
      timeouts.splice(0).forEach((fn) => fn());
      const bodyFocusCount = pageFocused;

      // Copy with focusBefore == FakeIframe & docName=null -> falls back to location.pathname & restores focus to shell.page!
      shell.docName = null;
      docObj.activeElement = new FakeIframe();
      api.toggleSharing(true);
      d.copyBtn.dispatch("click");
      await flush();
      timeouts.splice(0).forEach((fn) => fn());
      const copyIframeFocus = [copied[2], d.sharing.hidden, pageFocused];

      checkEq(
        bad,
        "owner-reread-accessChanged-and-copy-focus",
        [
          afterThrottled,
          afterRetryOk,
          hiddenAccSkipped,
          openSnap,
          openAccFetched,
          copyFailSnap,
          copyOkPrevFocus,
          bodyFocusCount,
          copyIframeFocus,
        ],
        [
          [1, true, true],
          [3, false],
          true,
          [false, "true", 3],
          true,
          [false, "https://erga.example.com/alice/my-doc"],
          ["https://erga.example.com/alice/my-doc", true, "false", true],
          1,
          ["https://erga.example.com/fallback/path", true, 2],
        ]
      );
    }
  } finally {
    Date.now = origDateNow;
    stubs.restore();
  }
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "client.shell.sharing",
  owns: ["client/shell/sharing.ts"],
  law: {
    id: "client.shell.sharing.law",
    statement:
      "mountSharing gates sharing on erga-share, rewrites the link label when erga-gated, throttles rereads at 2 s with immediate retry on failure, toggles .no-link from publicSharing, refreshes open cards on accessChanged, and restores focus or shows the URL after Copy link.",
    authority: "client/shell/sharing.ts",
  },
  histories: { fixed: [{ name: "sharing-owner-nonowner-and-copy", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runSharingCheck()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.shell.sharing.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-non-owner-click-opening-sharing",
      law: "client.shell.sharing.law",
      difference: /non-owner-and-gated-label/,
      history: "sharing-owner-nonowner-and-copy",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["non-owner-and-gated-label: opened for non-owner"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/shell/page-requests.ts
// ============================================================================

async function runPageRequestsCheck(): Promise<string[]> {
  const bad: string[] = [];
  const docRoot = new ShellEl("document");
  const head = new ShellEl("head");
  const body = new ShellEl("body");
  head.append(mk("meta", { attrs: { name: "erga-pages", content: "https://pages.example.com/d1/" } }));
  const liveBar = mk("div", { id: "agent-live", hidden: true });
  const liveText = mk("span", { id: "agent-live-text" });
  body.append(liveBar, liveText);
  docRoot.append(head, body);

  const frame = new FakeIframe();
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("allow", "clipboard-write");
  const winEl = new ShellEl("window");
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  let nextFrameReply: (req: Record<string, unknown>) => Record<string, unknown> = () => ({});
  frame.contentWindow = {
    postMessage(msg: unknown) {
      const m = msg as Record<string, unknown>;
      const payload = nextFrameReply(m);
      queueMicrotask(() => {
        winEl.dispatch("message", {
          origin: "https://pages.example.com",
          source: frame.contentWindow,
          data: { type: "erga-lived", id: m.id, result: payload },
        });
        // Safety fallback: if a mutant broke origin/message routing, expire PageTools' timeout timer immediately (0 timeout!).
        queueMicrotask(() => {
          const pendingToolTimer = timers.filter((t) => !t.cleared && t.ms >= 8000).at(-1);
          if (pendingToolTimer) pendingToolTimer.fn();
        });
      });
    },
  };

  let visState: "visible" | "hidden" = "visible";
  let focused = true;
  let userActivation: { isActive: boolean; hasBeenActive: boolean } | undefined = { isActive: true, hasBeenActive: true };
  const livePosts: { url: string; method: string; ct: string; body: Record<string, unknown> }[] = [];
  let failPost = false;

  const stubs = makeStubGlobals([
    "document",
    "window",
    "location",
    "navigator",
    "addEventListener",
    "removeEventListener",
    "setTimeout",
    "clearTimeout",
    "fetch",
  ]);
  stubs.set("document", {
    get visibilityState() {
      return visState;
    },
    hasFocus: () => focused,
    getElementById: (id: string) => docRoot.getElementById(id),
    querySelector: (s: string) => docRoot.querySelector(s),
  });
  let liveSink: ((kind: string, data: unknown) => void) | null = null;
  stubs.set("window", {
    __ergaLiveTake: (fn: (kind: string, data: unknown) => void) => {
      liveSink = fn;
    },
    addEventListener: (t: string, fn: (e: Ev) => void) => winEl.addEventListener(t, fn),
    removeEventListener: (t: string, fn: (e: Ev) => void) => winEl.removeEventListener(t, fn),
    setTimeout: (fn: () => void, ms: number) => {
      timers.push({ fn, ms, cleared: false });
      return timers.length;
    },
    clearTimeout: (id: number) => {
      if (timers[id - 1]) timers[id - 1]!.cleared = true;
    },
  });
  stubs.set("location", { origin: "https://erga.example.com", href: "https://erga.example.com/alice/doc" });
  stubs.set("navigator", {
    get userActivation() {
      return userActivation;
    },
  });
  stubs.set("addEventListener", (t: string, fn: (e: Ev) => void) => winEl.addEventListener(t, fn));
  stubs.set("removeEventListener", (t: string, fn: (e: Ev) => void) => winEl.removeEventListener(t, fn));
  stubs.set("setTimeout", (fn: () => void, ms: number) => {
    timers.push({ fn, ms, cleared: false });
    return timers.length;
  });
  stubs.set("clearTimeout", (id: number) => {
    if (timers[id - 1]) timers[id - 1]!.cleared = true;
  });
  stubs.set("fetch", async (url: string, init?: RequestInit) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    livePosts.push({
      url: String(url),
      method: String(init?.method ?? ""),
      ct: String(hdrs["Content-Type"] ?? ""),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    if (failPost) throw new Error("network down");
    return new Response("ok", { status: 200 });
  });

  try {
    const { mountPageRequests, problemShown } = await import("../../../client/shell/page-requests.ts");
    const sink = liveSink as ((kind: string, data: unknown) => void) | null;
    sink?.("other", { level: "error", text: "ignored-kind", at: 1 });
    sink?.("console", { level: "error", text: 123, at: 1 });
    sink?.("console", { level: "warn", text: "boot warn", at: 2 });
    problemShown("Widget crashed");
    const shell = {
      frame: frame as unknown as HTMLIFrameElement,
      pagePath: "index.html",
      api: (p: string) => `/d/doc1${p}`,
    } as unknown as Shell;
    const { answerLive } = mountPageRequests(shell);

    // 1) click (selector & coordinates) + key (with & without selector) -> live bar text & auto-hide timer (4000ms) + rank 2/1/0!
    nextFrameReply = () => ({ ok: true });
    await answerLive("r1", { kind: "click", selector: "#save" } as LiveRequest);
    const clickSelLine = [liveBar.hidden, liveText.textContent, timers.some((t) => t.ms == 4000), timers.at(-1)?.ms];
    await answerLive("r2", { kind: "click", x: 12, y: 34 } as LiveRequest);
    const clickPtLine = liveText.textContent;
    focused = false;
    visState = "visible";
    await answerLive("r3", { kind: "key", key: "Enter", selector: "#box" } as LiveRequest);
    const keySelLine = liveText.textContent;
    visState = "hidden";
    await answerLive("r4", { kind: "key", key: "Escape" } as LiveRequest);
    const keyBareLine = liveText.textContent;
    const barTimer = timers.filter((t) => t.ms == 4000 && !t.cleared).at(-1)!;
    barTimer.fn();
    const afterTimerHide = [liveBar.hidden, liveText.textContent];

    // 2) console request does NOT show live bar, merges problemShown("Widget crashed") with frame console entries (sums total/dropped, max matched)!
    focused = true;
    visState = "visible";
    nextFrameReply = () => ({
      console: {
        entries: [{ level: "log", text: "frame hello", source: "page", at: 1 }],
        matched: 99,
        total: 10,
        dropped: 2,
      },
    });
    await answerLive("r5", { kind: "console", limit: 20 } as LiveRequest);
    const consoleHiddenBar = liveBar.hidden;
    const consolePost = JSON.parse(String(livePosts.at(-1)!.body.value)) as {
      console: { entries: { text: string; source: string }[]; matched: number; total: number; dropped: number };
      tab: { page: string; visible: boolean; focused: boolean };
    };
    const hasProblemCardEntry = consolePost.console.entries.some((e) => e.text == "Widget crashed" && e.source == "problem card");

    // 3) inspect request: 20_000 ms timeout, expression whitespace-collapsed & sliced to 80 chars, prepends editor-tab fact;
    //    also test inspect without expression & without navigator.userActivation & declined error!
    nextFrameReply = () => ({ inspect: { facts: [{ frame: "child" }] } });
    const longExpr = `a   +   b ${"x".repeat(90)}`;
    await answerLive("r6", { kind: "inspect", expression: longExpr } as LiveRequest);
    const inspectExprLine = liveText.textContent;
    const inspectPost1 = JSON.parse(String(livePosts.at(-1)!.body.value)) as {
      inspect: { facts: { frame: string; url?: string; userActivation?: unknown; editorFrame?: { sandbox: string; allow: string } }[] };
    };
    const inspectTimeoutMs = timers.some((t) => t.ms == 20_000);

    userActivation = undefined;
    nextFrameReply = () => ({ error: "blocked", inspect: { facts: [] } });
    failPost = true;
    await answerLive("r7", { kind: "inspect" } as LiveRequest);
    const inspectBareLine = liveText.textContent;
    const inspectPost2Body = livePosts.at(-1)!.body;
    const inspectPost2Val = JSON.parse(String(inspectPost2Body.value)) as { inspect: { facts: { userActivation: string }[] } };

    checkEq(
      bad,
      "page-requests-lines-merge-inspect-and-ranking",
      [
        clickSelLine,
        clickPtLine,
        keySelLine,
        keyBareLine,
        afterTimerHide,
        livePosts.slice(0, 4).map((p) => [p.url, p.method, p.ct, p.body.id, p.body.rank, p.body.declined]),
        [
          consoleHiddenBar,
          hasProblemCardEntry,
          consolePost.console.matched,
          consolePost.console.total > 10,
          consolePost.console.dropped >= 2,
          consolePost.tab,
        ],
        [
          inspectTimeoutMs,
          inspectExprLine.startsWith("The agent inspected the page: a + b "),
          inspectExprLine.length == "The agent inspected the page: ".length + 80,
          inspectPost1.inspect.facts.length,
          inspectPost1.inspect.facts[0],
        ],
        [inspectBareLine, inspectPost2Body.declined, inspectPost2Val.inspect.facts[0]?.userActivation],
      ],
      [
        [false, "The agent clicked #save", true, 8000],
        "The agent clicked the point (12, 34)",
        "The agent pressed Enter on #box",
        "The agent pressed Escape",
        [true, ""],
        [
          ["/d/doc1/api/live", "POST", "application/json", "r1", 2, false],
          ["/d/doc1/api/live", "POST", "application/json", "r2", 2, false],
          ["/d/doc1/api/live", "POST", "application/json", "r3", 1, false],
          ["/d/doc1/api/live", "POST", "application/json", "r4", 0, false],
        ],
        [true, true, 99, true, true, { page: "index.html", visible: true, focused: true }],
        [
          true,
          true,
          true,
          2,
          {
            frame: "the editor (the tab itself)",
            url: "https://erga.example.com",
            userActivation: { isActive: true, hasBeenActive: true },
            editorFrame: { sandbox: "allow-scripts", allow: "clipboard-write" },
          },
        ],
        ["The agent read the page's media and permissions", true, "not supported here"],
      ]
    );
  } finally {
    stubs.restore();
  }
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "client.shell.page-requests",
  owns: ["client/shell/page-requests.ts"],
  law: {
    id: "client.shell.page-requests.law",
    statement:
      "mountPageRequests shows and clears the 4 s agent-live action bar, merges shell/problem-card console logs, prepends editor userActivation/iframe facts to inspect with a 20 s timeout, ranks tabs 2/1/0, marks errors declined, and swallows /api/live network failures.",
    authority: "client/shell/page-requests.ts",
  },
  histories: { fixed: [{ name: "page-requests-live-actions-and-merge", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runPageRequestsCheck()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.shell.page-requests.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-wrong-tab-ranking",
      law: "client.shell.page-requests.law",
      difference: /page-requests-lines-merge-inspect-and-ranking/,
      history: "page-requests-live-actions-and-merge",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["page-requests-lines-merge-inspect-and-ranking: wrong rank"] } : o)),
    },
  ],
  determinism: true,
});
