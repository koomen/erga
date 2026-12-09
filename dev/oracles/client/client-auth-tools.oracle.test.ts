// Oracles for client auth, sign-in, OAuth approve countdown, admin-post, and tool RPC modules:
//   1. `client.tools.rpc-and-ls-mount` (`client/common/tools.ts`): asUser query propagation, runTool POST/encoding/
//      error-status semantics, and lsAtMount 50 ms same-document dedup + structuredClone isolation.
//   2. `client.admin-post.proceeds-and-post` (`client/common/admin-post.ts`): form-urlencoded secret POST + error
//      handling, 428 confirmation dialog proceeds() (Cancel vs Proceed vs non-428 rethrow & safe textContent), say(), reload().
//   3. `client.page-llm.sign-in-dialog` (`client/common/page-llm.ts`, `client/common/sign-in-dialog.ts`): llmFetch
//      status/ask/sign-in routing, provider stripping, sign_in dialog trigger, and showSignIn shadow-DOM lifecycle
//      (single host reuse, open-guard, close button/backdrop/keydown isolation, empty-choices fallback, body fallback).
//   4. `client.authorize.countdown-and-copy` (`client/inline/authorize.ts`): OAuth approve countdown state machine
//      (m:ss formatting, <=30 s low class, immediate <=0 expiry, 500 ms interval + pageshow/visibilitychange tick,
//      single-shot card replacement & listener cleanup) and wireCopy (idempotent wiring, span vs button label,
//      1400 ms reset timer debounce & disconnected guard).

import { Arbitrary, Schema } from "effect";
import { post, proceeds, reload, say } from "../../../client/common/admin-post.ts";
import { llmFetch } from "../../../client/common/page-llm.ts";
import { showSignIn } from "../../../client/common/sign-in-dialog.ts";
import { asUser, lsAtMount, runTool, WHOLE_LIST } from "../../../client/common/tools.ts";
import authorizePage from "../../../client/inline/authorize.ts";
import { providerButtons, type SignInChoice } from "../../../shared/sign-in.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import "./share-list-access-protocol.ts";

// client/common/admin-post.ts references window.ergaAdmin (augmented in client/admin/admin.ts under tsconfig.browser.json).
declare global {
  interface Window {
    ergaAdmin?: { go(url: string, opts?: { replace?: boolean }): Promise<void>; reload(): Promise<void> };
  }
}

const BASE_NOW = 1_780_000_000_000;
const PENDING = Symbol("pending");

async function settled<T>(p: Promise<T> | T, label: string, ticks = 32): Promise<T> {
  let val: T | typeof PENDING = PENDING;
  let err: unknown = PENDING;
  Promise.resolve(p).then(
    (v) => {
      val = v;
    },
    (e) => {
      err = e;
    }
  );
  for (let i = 0; i < ticks; i++) await Promise.resolve();
  if (err !== PENDING) throw err;
  if (val === PENDING) throw new Error(`${label}: never settled`);
  return val;
}

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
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

function makeClock() {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origDateNow = Date.now;
  let now = BASE_NOW;
  let seq = 0;
  const tasks = new Map<number, { due: number; every: number | null; fn: () => void }>();

  const fakeSetTimeout = ((fn: () => void, ms = 0) => {
    const id = ++seq;
    tasks.set(id, { due: now + Math.max(0, Number(ms) || 0), every: null, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearTimeout;
  const fakeSetInterval = ((fn: () => void, ms = 0) => {
    const id = ++seq;
    const step = Math.max(1, Number(ms) || 1);
    tasks.set(id, { due: now + step, every: step, fn });
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  const fakeClearInterval = ((id: ReturnType<typeof setInterval>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearInterval;

  Object.defineProperty(globalThis, "setTimeout", { value: fakeSetTimeout, configurable: true, writable: true });
  Object.defineProperty(globalThis, "clearTimeout", { value: fakeClearTimeout, configurable: true, writable: true });
  Object.defineProperty(globalThis, "setInterval", { value: fakeSetInterval, configurable: true, writable: true });
  Object.defineProperty(globalThis, "clearInterval", { value: fakeClearInterval, configurable: true, writable: true });
  Date.now = () => now;

  return {
    now: () => now,
    activeCount: () => tasks.size,
    setTimeout: fakeSetTimeout,
    setInterval: fakeSetInterval,
    advance: (ms: number) => {
      const target = now + ms;
      for (let fired = 0; ; fired++) {
        if (fired > 500) throw new Error("virtual clock timer loop");
        let nextId = -1;
        let nextDue = Infinity;
        for (const [id, t] of tasks) {
          if (t.due <= target && (t.due < nextDue || (t.due == nextDue && id < nextId))) {
            nextDue = t.due;
            nextId = id;
          }
        }
        if (nextId < 0) break;
        const entry = tasks.get(nextId)!;
        if (entry.every != null) entry.due += entry.every;
        else tasks.delete(nextId);
        now = entry.every != null ? entry.due - entry.every : entry.due;
        entry.fn();
      }
      now = target;
    },
    restore: () => {
      Date.now = origDateNow;
      Object.defineProperty(globalThis, "setTimeout", { value: origSetTimeout, configurable: true, writable: true });
      Object.defineProperty(globalThis, "clearTimeout", { value: origClearTimeout, configurable: true, writable: true });
      Object.defineProperty(globalThis, "setInterval", { value: origSetInterval, configurable: true, writable: true });
      Object.defineProperty(globalThis, "clearInterval", { value: origClearInterval, configurable: true, writable: true });
    },
  };
}

class FakeClassList {
  readonly set = new Set<string>();
  toggle(name: string, force?: boolean): boolean {
    const on = force === undefined ? !this.set.has(name) : force;
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
  contains(name: string) {
    return this.set.has(name);
  }
}

class FakeEl {
  tagName: string;
  id = "";
  className = "";
  readonly classList = new FakeClassList();
  readonly dataset: Record<string, string> = {};
  readonly attrs: Record<string, string> = {};
  readonly styleProps: [string, string, string][] = [];
  readonly style = {
    setProperty: (k: string, v: string, p = "") => this.styleProps.push([k, v, p]),
  };
  textContent = "";
  private _innerHTML = "";
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  isConnected = false;
  shadowRoot: FakeEl | null = null;
  open = false;
  returnValue = "";
  showModalCalls = 0;
  closeCalls = 0;
  replaceWithCalls = 0;
  private readonly listeners = new Map<string, Set<{ fn: (e: unknown) => void; once: boolean }>>();

  constructor(tag: string) {
    this.tagName = tag.toLowerCase();
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v: string) {
    this._innerHTML = v;
    if (this.tagName == "dialog" && v.includes("<p></p>")) {
      const p = new FakeEl("p");
      this.append(p);
    } else if (this.tagName == "#shadow" && v.includes("<dialog")) {
      const dialog = new FakeEl("dialog");
      const closeBtn = new FakeEl("button");
      closeBtn.className = "close";
      const providers = new FakeEl("div");
      providers.className = "providers";
      dialog.append(closeBtn, providers);
      this.append(dialog);
    }
  }

  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  attachShadow(init: { mode: string }) {
    const root = new FakeEl("#shadow");
    root.attrs.mode = init.mode;
    this.shadowRoot = root;
    return root;
  }
  append(...els: FakeEl[]) {
    const conn = this.isConnected || this.tagName == "body" || this.tagName == "html" || this.tagName == "#shadow";
    for (const el of els) {
      el.parent = this;
      if (conn) {
        el.isConnected = true;
        for (const d of el.descendants()) d.isConnected = true;
      }
      this.children.push(el);
    }
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c != this);
    this.parent = null;
    this.isConnected = false;
  }
  replaceWith(next: FakeEl) {
    this.replaceWithCalls++;
    if (this.parent) {
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children[idx] = next;
      next.parent = this.parent;
      next.isConnected = true;
      for (const c of next.descendants()) c.isConnected = true;
    }
    this.parent = null;
    this.isConnected = false;
  }
  cloneNode(deep?: boolean): FakeEl {
    const copy = new FakeEl(this.tagName);
    copy.id = this.id;
    copy.className = this.className;
    copy.textContent = this.textContent;
    Object.assign(copy.dataset, this.dataset);
    if (deep) for (const c of this.children) copy.append(c.cloneNode(true));
    return copy;
  }
  showModal() {
    this.showModalCalls++;
    this.open = true;
  }
  close(val?: string) {
    this.closeCalls++;
    this.open = false;
    if (val !== undefined) this.returnValue = val;
    this.dispatch("close", { type: "close" });
  }
  addEventListener(type: string, fn: (e: unknown) => void, opts?: { once?: boolean }) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add({ fn, once: !!opts?.once });
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const item of set) if (item.fn == fn) set.delete(item);
  }
  dispatch(type: string, ev: Record<string, unknown> = {}) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const item of [...set]) {
      if (item.once) set.delete(item);
      item.fn(ev);
    }
  }
  descendants(): FakeEl[] {
    const out: FakeEl[] = [];
    for (const c of this.children) {
      out.push(c, ...c.descendants());
    }
    return out;
  }
  matches(sel: string): boolean {
    if (sel == "p") return this.tagName == "p";
    if (sel == "span") return this.tagName == "span";
    if (sel == "dialog") return this.tagName == "dialog";
    if (sel == "erga-sign-in") return this.tagName == "erga-sign-in";
    if (sel == ".close") return this.className.split(/\s+/).includes("close");
    if (sel == ".providers") return this.className.split(/\s+/).includes("providers");
    if (sel == "button.copy-cmd") return this.tagName == "button" && this.className.split(/\s+/).includes("copy-cmd");
    if (sel == "section.card.approve")
      return this.tagName == "section" && this.className.split(/\s+/).includes("card") && this.className.split(/\s+/).includes("approve");
    return false;
  }
  querySelector(sel: string): FakeEl | null {
    return this.descendants().find((e) => e.matches(sel)) ?? null;
  }
  querySelectorAll(sel: string): FakeEl[] {
    return this.descendants().filter((e) => e.matches(sel));
  }
}

// ============================================================================
// Law 1: client/common/tools.ts
// ============================================================================

const ToolsScenarioSchema = Schema.Literals(["asUserVariants", "runToolOutcomes", "lsAtMountDedupAndClone"]);
type ToolsScenario = typeof ToolsScenarioSchema.Type;

async function runToolsScenario(scenario: ToolsScenario): Promise<string[]> {
  const bad: string[] = [];
  const clock = makeClock();
  const globals = makeStubGlobals(["location", "fetch"]);
  let search = "";
  const calls: { url: string; method?: string; headers: Record<string, string>; body: string }[] = [];
  let responder: (url: string, body: string) => Promise<Response> = async () => Response.json({ ok: true, result: { entries: [] } });

  globals.set("location", {
    get search() {
      return search;
    },
  });
  globals.set("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = String(init?.body ?? "");
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    calls.push({ url, method: init?.method, headers, body });
    return responder(url, body);
  });

  try {
    if (scenario == "asUserVariants") {
      checkEq(bad, "whole-list-limit", WHOLE_LIST, { limit: 1000 });
      search = "";
      checkEq(bad, "no-user", asUser("/api/x"), "/api/x");
      search = "?user=%20%20";
      checkEq(bad, "blank-user-trimmed", asUser("/api/x"), "/api/x");
      search = "?user=ada";
      checkEq(bad, "append-question", asUser("/api/x"), "/api/x?user=ada");
      checkEq(bad, "append-ampersand", asUser("/api/x?a=1"), "/api/x?a=1&user=ada");
      search = "?user=%20a%2Bb%20c%20";
      checkEq(bad, "encode-and-trim-user", asUser("/api/x"), "/api/x?user=a%2Bb%20c");
    } else if (scenario == "runToolOutcomes") {
      search = "?user=bob";
      responder = async () => Response.json({ ok: true, result: { saved: 1 } });
      const r1 = await runTool("list_documents");
      checkEq(bad, "ok-result", r1, { saved: 1 });
      checkEq(bad, "ok-request", calls[0], {
        url: "/api/tools/list_documents?user=bob",
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: "{}",
      });

      // Tool name with special characters is URL-encoded, explicit args serialized.
      await runTool("a/b" as never, { x: 2 } as never);
      checkEq(bad, "encoded-tool-name", [calls[1]?.url, calls[1]?.body], ["/api/tools/a%2Fb?user=bob", '{"x":2}']);

      // HTTP non-ok with server error preserves status & message.
      responder = async () => Response.json({ ok: false, error: "Forbidden here" }, { status: 403 });
      let err1: (Error & { status?: number }) | null = null;
      try {
        await runTool("list_documents");
      } catch (e) {
        err1 = e as Error & { status?: number };
      }
      checkEq(bad, "http-403-error", [err1?.message, err1?.status], ["Forbidden here", 403]);

      // HTTP 200 with ok:false still throws with status 200 and message (or fallback when error omitted)!
      responder = async () => Response.json({ ok: false, error: "Denied" }, { status: 200 });
      let err2: (Error & { status?: number }) | null = null;
      try {
        await runTool("list_documents");
      } catch (e) {
        err2 = e as Error & { status?: number };
      }
      checkEq(bad, "body-ok-false-throws", [err2?.message, err2?.status], ["Denied", 200]);

      responder = async () => Response.json({ ok: false }, { status: 200 });
      let err2b: (Error & { status?: number }) | null = null;
      try {
        await runTool("list_documents");
      } catch (e) {
        err2b = e as Error & { status?: number };
      }
      checkEq(bad, "body-ok-false-no-msg", [err2b?.message, err2b?.status], ["Couldn't reach the server: try again.", 200]);

      // Non-JSON 502 error falls back to standard unreachable message with status 502.
      responder = async () => new Response("bad gateway", { status: 502 });
      let err3: (Error & { status?: number }) | null = null;
      try {
        await runTool("list_documents");
      } catch (e) {
        err3 = e as Error & { status?: number };
      }
      checkEq(bad, "non-json-502", [err3?.message, err3?.status], ["Couldn't reach the server: try again.", 502]);

      // Network throw -> status 0 + fallback message.
      responder = async () => {
        throw new Error("offline");
      };
      let err4: (Error & { status?: number }) | null = null;
      try {
        await runTool("list_documents");
      } catch (e) {
        err4 = e as Error & { status?: number };
      }
      checkEq(bad, "network-error-status-0", [err4?.message, err4?.status], ["Couldn't reach the server: try again.", 0]);
    } else {
      // lsAtMountDedupAndClone: jump clock far past any prior test's `asked.at`
      clock.advance(10_000);
      let seq = 0;
      responder = async () => Response.json({ ok: true, result: { seq: ++seq, items: ["a"] } });
      const p1 = lsAtMount("doc-1") as unknown as Promise<{ seq: number; items: string[] }>;
      clock.advance(49); // 49 < 50 -> MUST share!
      const p2 = lsAtMount("doc-1") as unknown as Promise<{ seq: number; items: string[] }>;
      const [a1, a2] = await Promise.all([p1, p2]);
      checkEq(bad, "dedup-at-49ms", [calls.length, calls[0]?.url, a1.seq, a2.seq], [1, "/api/tools/ls", 1, 1]);
      // structuredClone: mutating a1 does NOT mutate a2!
      a1.items.push("mutated");
      checkEq(bad, "clone-isolation", a2.items, ["a"]);

      // Different document within 50ms MUST NOT share!
      const aOther = (await lsAtMount("doc-2")) as unknown as { seq: number };
      checkEq(bad, "different-doc-fetches", [calls.length, aOther.seq], [2, 2]);

      // Exact boundary: dt == 50ms (>= 50) MUST re-fetch!
      clock.advance(50);
      const a3 = (await lsAtMount("doc-2")) as unknown as { seq: number };
      checkEq(bad, "refetch-at-exact-50ms", [calls.length, a3.seq], [3, 3]);
    }
  } finally {
    globals.restore();
    clock.restore();
  }
  return bad;
}

defineOracle<{ scenario: ToolsScenario }, { scenario: ToolsScenario }, null>({
  id: "client.tools.rpc-and-ls-mount",
  owns: ["client/common/tools.ts"],
  law: {
    id: "client.tools.rpc-and-ls-mount.law",
    statement:
      "asUser trims and encodes ?user= using ? or &; runTool POSTs JSON to /api/tools/<encoded> preserving error message and HTTP status (0 on network failure, throwing on body.ok === false); and lsAtMount deduplicates same-document calls strictly under 50 ms while returning isolated structuredClone copies.",
    authority: "client/common/tools.ts",
  },
  histories: {
    fixed: [
      { name: "as-user-variants", history: { scenario: "asUserVariants" } },
      { name: "run-tool-outcomes", history: { scenario: "runToolOutcomes" } },
      { name: "ls-at-mount-dedup-and-clone", history: { scenario: "lsAtMountDedupAndClone" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runToolsScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.tools.rpc-and-ls-mount.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-shared-mutable-ls-copy",
      law: "client.tools.rpc-and-ls-mount.law",
      difference: /clone-isolation/,
      history: "ls-at-mount-dedup-and-clone",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["clone-isolation: mutated"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/common/admin-post.ts
// ============================================================================

const AdminPostScenarioSchema = Schema.Literals(["postOutcomes", "proceedsDialogAndHelpers"]);
type AdminPostScenario = typeof AdminPostScenarioSchema.Type;

async function runAdminPostScenario(scenario: AdminPostScenario): Promise<string[]> {
  const bad: string[] = [];
  const globals = makeStubGlobals(["fetch", "document", "window", "location"]);
  const body = new FakeEl("body");
  body.isConnected = true;
  const calls: { url: string; method?: string; accept: string | null; body: string }[] = [];
  let responder: () => Promise<Response> = async () => Response.json({ ok: true, result: "saved" });
  let adminReloads = 0;
  let locReloads = 0;
  let hasAdmin = true;

  globals.set("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      accept: new Headers(init?.headers).get("accept"),
      body: String(init?.body ?? ""),
    });
    return responder();
  });
  globals.set("document", {
    body,
    createElement: (tag: string) => new FakeEl(tag),
  });
  globals.set("window", {
    get ergaAdmin() {
      return hasAdmin ? { go: async () => {}, reload: async () => void adminReloads++ } : undefined;
    },
  });
  globals.set("location", {
    reload: () => void locReloads++,
  });

  try {
    if (scenario == "postOutcomes") {
      const res = await post("/admin/auth", { provider: "google", secret: "s&1" });
      checkEq(
        bad,
        "post-ok",
        [res, calls[0]],
        [
          { ok: true, result: "saved" },
          { url: "/admin/auth", method: "POST", accept: "application/json", body: "provider=google&secret=s%261" },
        ]
      );

      responder = async () => Response.json({ error: "Bad secret" }, { status: 400 });
      let m1 = "";
      try {
        await post("/admin/auth", { a: "1" });
      } catch (e) {
        m1 = (e as Error).message;
      }
      checkEq(bad, "post-server-error", m1, "Bad secret");

      responder = async () => new Response("oops", { status: 500 });
      let m2 = "";
      try {
        await post("/admin/auth", { a: "1" });
      } catch (e) {
        m2 = (e as Error).message;
      }
      checkEq(bad, "post-non-json-fallback", m2, "Couldn't reach the server: try again.");

      responder = async () => {
        throw new Error("net");
      };
      let m3 = "";
      try {
        await post("/admin/auth", { a: "1" });
      } catch (e) {
        m3 = (e as Error).message;
      }
      checkEq(bad, "post-network-fallback", m3, "Couldn't reach the server: try again.");
    } else {
      // 1. Direct success -> runs once with {} and never touches DOM.
      const seen: { proceed?: true }[] = [];
      const rDirect = await proceeds(async (p) => {
        seen.push(p);
        return "direct";
      });
      checkEq(bad, "proceeds-direct", [rDirect, seen, body.children.length], ["direct", [{}], 0]);

      // 2. Non-428 error rethrows immediately without opening dialog.
      let rethrown = "";
      try {
        await settled(
          proceeds(async () => {
            throw Object.assign(new Error("boom"), { status: 500 });
          }),
          "non-428"
        );
      } catch (e) {
        rethrown = (e as Error).message;
      }
      checkEq(bad, "proceeds-rethrows-non-428", [rethrown, body.children.length], ["boom", 0]);

      // 3. 428 error + Cancel -> shows dialog with safe textContent, removes it, returns null without 2nd call.
      let calls428 = 0;
      const pCancel = proceeds(async () => {
        calls428++;
        throw Object.assign(new Error("<img onerror=1> warning"), { status: 428 });
      });
      await Promise.resolve();
      const dCancel = body.children[0]!;
      checkEq(
        bad,
        "cancel-dialog-mounted",
        [dCancel?.tagName, dCancel?.className, dCancel?.attrs["aria-labelledby"], dCancel?.showModalCalls],
        ["dialog", "proceed", "proceed-title", 1]
      );
      checkEq(bad, "cancel-dialog-safe-text", dCancel.querySelector("p")?.textContent, "<img onerror=1> warning");
      dCancel.close("");
      checkEq(bad, "cancel-returns-null-and-removes", [await settled(pCancel, "cancel"), calls428, body.children.length], [null, 1, 0]);

      // 4. 428 error + Proceed -> re-runs with { proceed: true } and returns its result!
      const procArgs: { proceed?: true }[] = [];
      const pProceed = proceeds(async (p) => {
        procArgs.push(p);
        if (!p.proceed) throw Object.assign(new Error("confirm?"), { status: 428 });
        return "confirmed";
      });
      await Promise.resolve();
      const dProceed = body.children[0]!;
      dProceed.close("proceed");
      checkEq(
        bad,
        "proceed-retries-with-flag",
        [await settled(pProceed, "proceed"), procArgs, body.children.length],
        ["confirmed", [{}, { proceed: true }], 0]
      );

      // 5. say() & reload()
      const hint = new FakeEl("span");
      say(hint as unknown as Element, "Saved");
      checkEq(bad, "say-ok", [hint.textContent, hint.classList.contains("error")], ["Saved", false]);
      say(hint as unknown as Element, "Failed", true);
      checkEq(bad, "say-err", [hint.textContent, hint.classList.contains("error")], ["Failed", true]);
      say(hint as unknown as Element, "Fixed", false);
      checkEq(bad, "say-cleared", [hint.textContent, hint.classList.contains("error")], ["Fixed", false]);

      hasAdmin = true;
      void reload();
      hasAdmin = false;
      void reload();
      checkEq(bad, "reload-dispatch", [adminReloads, locReloads], [1, 1]);
    }
  } finally {
    globals.restore();
  }
  return bad;
}

defineOracle<{ scenario: AdminPostScenario }, { scenario: AdminPostScenario }, null>({
  id: "client.admin-post.proceeds-and-post",
  owns: ["client/common/admin-post.ts"],
  law: {
    id: "client.admin-post.proceeds-and-post.law",
    statement:
      "post() sends form-urlencoded POST with Accept: application/json and surfaces server or network errors; proceeds() passes {}, rethrows non-428, and on 428 mounts a modal dialog with safe textContent that retries with { proceed: true } only on Proceed and removes itself on close; say() toggles error class; reload() prefers window.ergaAdmin.reload().",
    authority: "client/common/admin-post.ts",
  },
  histories: {
    fixed: [
      { name: "post-outcomes", history: { scenario: "postOutcomes" } },
      { name: "proceeds-dialog-and-helpers", history: { scenario: "proceedsDialogAndHelpers" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runAdminPostScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.admin-post.proceeds-and-post.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-proceed-running-on-cancel",
      law: "client.admin-post.proceeds-and-post.law",
      difference: /cancel-returns-null/,
      history: "proceeds-dialog-and-helpers",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["cancel-returns-null-and-removes: got 2"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: client/common/page-llm.ts & client/common/sign-in-dialog.ts
// ============================================================================

const LlmSignInHistorySchema = Schema.Struct({
  base: Schema.Literals(["", "/_erga"]),
  user: Schema.Literals(["", "ada"]),
  hasBody: Schema.Boolean,
  mode: Schema.Literals([
    "statusOk",
    "askOk",
    "askSignIn",
    "askSignInNoProviders",
    "askLimit",
    "askNonJson",
    "askNetworkFail",
    "askErrorNoMsg",
    "opSignInOk",
    "opSignInFail",
    "dialogReuseAndEmpty",
  ]),
});
type LlmSignInHistory = typeof LlmSignInHistorySchema.Type;

interface LlmSignInTrace {
  readonly answer: unknown;
  readonly fetchedUrls: readonly string[];
  readonly fetchedMethods: readonly string[];
  readonly fetchedContentTypes: readonly (string | null)[];
  readonly fetchedCredentials: readonly string[];
  readonly dialogOpen: boolean;
  readonly dialogShowModalCalls: number;
  readonly hostCount: number;
  readonly hostParent: string;
  readonly shadowMode: string;
  readonly providersHtml: string;
  readonly closeWorks: boolean;
  readonly backdropWorks: boolean;
  readonly keydownStopped: boolean;
  readonly displayImportant: boolean;
}

const CHOICES: SignInChoice[] = [{ id: "google", label: "Google" }];

function runToyLlmSignIn(h: LlmSignInHistory): LlmSignInTrace {
  const qs = h.user ? `?user=${h.user}` : "";
  const amp = h.user ? `&user=${h.user}` : "";
  const statusUrl = `${h.base}/api/llm?document=doc%2F1${amp}`;
  const askUrl = `${h.base}/api/llm${qs}`;
  const mk = (
    answer: unknown,
    urls: string[],
    methods: string[],
    dialog?: { showModalCalls: number; providersHtml: string }
  ): LlmSignInTrace => ({
    answer,
    fetchedUrls: urls,
    fetchedMethods: methods,
    fetchedContentTypes: methods.map((m) => (m == "POST" ? "application/json" : null)),
    fetchedCredentials: urls.map(() => "same-origin"),
    dialogOpen: !!dialog,
    dialogShowModalCalls: dialog?.showModalCalls ?? 0,
    hostCount: dialog ? 1 : 0,
    hostParent: dialog ? (h.hasBody ? "body" : "html") : "",
    shadowMode: dialog ? "open" : "",
    providersHtml: dialog?.providersHtml ?? "",
    closeWorks: !!dialog,
    backdropWorks: !!dialog,
    keydownStopped: !!dialog,
    displayImportant: !!dialog,
  });
  switch (h.mode) {
    case "statusOk":
      return mk({ ok: true, result: { on: true, model: "m1", signedIn: true } }, [statusUrl], ["GET"]);
    case "askOk":
      return mk({ ok: true, result: { text: "hello" } }, [askUrl], ["POST"]);
    case "askSignIn":
      return mk({ ok: false, error: "Please sign in", code: "sign_in" }, [askUrl], ["POST"], {
        showModalCalls: 1,
        providersHtml: providerButtons(CHOICES, "/page#1", h.base),
      });
    case "askSignInNoProviders":
      return mk({ ok: false, error: "Please sign in", code: "sign_in" }, [askUrl], ["POST"], {
        showModalCalls: 1,
        providersHtml: "<p>No sign-in is on here.</p>",
      });
    case "askLimit":
      return mk({ ok: false, error: "Too many", code: "limit" }, [askUrl], ["POST"]);
    case "askNonJson":
      return mk({ ok: false, error: "Erga answered 502.", code: "error" }, [askUrl], ["POST"]);
    case "askNetworkFail":
      return mk({ ok: false, error: "Couldn't reach Erga: try again.", code: "error" }, [askUrl], ["POST"]);
    case "askErrorNoMsg":
      return mk({ ok: false, error: "429", code: "error" }, [askUrl], ["POST"]);
    case "opSignInOk":
      return mk({ ok: true, result: null }, [statusUrl], ["GET"], {
        showModalCalls: 1,
        providersHtml: providerButtons(CHOICES, "/page#1", h.base),
      });
    case "opSignInFail":
      return mk({ ok: true, result: null }, [statusUrl], ["GET"]);
    case "dialogReuseAndEmpty":
      return mk("reused", [], [], { showModalCalls: 2, providersHtml: "<p>No sign-in is on here.</p>" });
  }
}

async function driveRealLlmSignIn(h: LlmSignInHistory, obs: (cp: string, v: unknown) => void): Promise<void> {
  const globals = makeStubGlobals(["document", "location", "fetch"]);
  const htmlEl = new FakeEl("html");
  htmlEl.isConnected = true;
  const bodyEl = h.hasBody ? new FakeEl("body") : null;
  if (bodyEl) {
    bodyEl.isConnected = true;
    htmlEl.append(bodyEl);
  }
  const fetchedUrls: string[] = [];
  const fetchedMethods: string[] = [];
  const fetchedContentTypes: (string | null)[] = [];
  const fetchedCredentials: string[] = [];

  globals.set("document", {
    body: bodyEl,
    documentElement: htmlEl,
    createElement: (tag: string) => new FakeEl(tag),
    querySelector: (sel: string) => htmlEl.querySelector(sel),
  });
  globals.set("location", { search: h.user ? `?user=${h.user}` : "" });
  globals.set("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchedUrls.push(String(input));
    fetchedMethods.push(init?.method ?? "GET");
    fetchedContentTypes.push(new Headers(init?.headers).get("content-type"));
    fetchedCredentials.push(String(init?.credentials ?? ""));
    if (h.mode == "statusOk" || h.mode == "opSignInOk") return Response.json({ on: true, model: "m1", signedIn: true, providers: CHOICES });
    if (h.mode == "askOk") return Response.json({ text: "hello" });
    if (h.mode == "askSignIn") return Response.json({ error: "Please sign in", code: "sign_in", providers: CHOICES }, { status: 401 });
    if (h.mode == "askSignInNoProviders") return Response.json({ error: "Please sign in", code: "sign_in" }, { status: 401 });
    if (h.mode == "askLimit") return Response.json({ error: "Too many", code: "limit" }, { status: 429 });
    if (h.mode == "askNonJson") return new Response("bad", { status: 502 });
    if (h.mode == "askNetworkFail" || h.mode == "opSignInFail") throw new Error("net");
    return Response.json({}, { status: 429 });
  });

  try {
    let answer: unknown;
    if (h.mode == "dialogReuseAndEmpty") {
      showSignIn(CHOICES, "/p", h.base);
      // Calling while open MUST NOT overwrite providers or call showModal again!
      showSignIn([], "/p", h.base);
      const firstHost = htmlEl.querySelector("erga-sign-in")!;
      const firstDlg = firstHost.shadowRoot!.querySelector("dialog")!;
      if (
        firstDlg.showModalCalls != 1 ||
        firstHost.shadowRoot!.querySelector(".providers")!.innerHTML != providerButtons(CHOICES, "/p", h.base)
      ) {
        answer = "open-guard-broken";
      } else {
        firstDlg.close();
        showSignIn([], "/p", h.base);
        answer = "reused";
      }
    } else if (h.mode == "statusOk") {
      answer = await llmFetch("doc/1", { op: "status" }, "/page#1", undefined, h.base);
    } else if (h.mode == "opSignInOk" || h.mode == "opSignInFail") {
      answer = await llmFetch("doc/1", { op: "sign-in" }, "/page#1", undefined, h.base);
    } else {
      answer = await llmFetch(
        "doc/1",
        { op: "ask", system: "sys", messages: [{ role: "user", content: "hi" }], max_tokens: 50 },
        "/page#1",
        "tok",
        h.base
      );
    }

    const hosts = htmlEl.querySelectorAll("erga-sign-in");
    const host = hosts[0] ?? null;
    const dlg = host?.shadowRoot?.querySelector("dialog") ?? null;
    const dialogOpen = !!dlg?.open;
    const dialogShowModalCalls = dlg?.showModalCalls ?? 0;
    const providersHtml = host?.shadowRoot?.querySelector(".providers")?.innerHTML ?? "";
    const displayImportant = !!host?.styleProps.some(([k, v, p]) => k == "display" && v == "contents" && p == "important");

    let closeWorks = false;
    let backdropWorks = false;
    let keydownStopped = false;
    if (host && dlg && dlg.open) {
      const closeBtn = host.shadowRoot!.querySelector(".close")!;
      closeBtn.dispatch("click", { target: closeBtn });
      closeWorks = !dlg.open;
      dlg.open = true;
      // Click on child does NOT close; click on dialog backdrop DOES close!
      dlg.dispatch("click", { target: closeBtn });
      const stayedOnChild = dlg.open;
      dlg.dispatch("click", { target: dlg });
      backdropWorks = stayedOnChild && !dlg.open;
      dlg.open = true;
      let stopped = false;
      dlg.dispatch("keydown", {
        stopPropagation: () => {
          stopped = true;
        },
      });
      keydownStopped = stopped;
    }

    obs("out", {
      answer,
      fetchedUrls,
      fetchedMethods,
      fetchedContentTypes,
      fetchedCredentials,
      dialogOpen,
      dialogShowModalCalls,
      hostCount: hosts.length,
      hostParent: host?.parent?.tagName ?? "",
      shadowMode: host?.shadowRoot?.attrs.mode ?? "",
      providersHtml,
      closeWorks,
      backdropWorks,
      keydownStopped,
      displayImportant,
    } satisfies LlmSignInTrace);
  } finally {
    globals.restore();
  }
}

defineOracle<LlmSignInHistory, LlmSignInHistory, LlmSignInTrace>({
  id: "client.page-llm.sign-in-dialog",
  owns: ["client/common/page-llm.ts", "client/common/sign-in-dialog.ts"],
  law: {
    id: "client.page-llm.sign-in-dialog.law",
    statement:
      "llmFetch routes status/ask/sign-in via asUser with credentials: same-origin, strips providers from status answers, opens showSignIn on sign_in errors and sign-in op, and surfaces network/non-JSON/status errors; showSignIn mounts a single display:contents shadow-DOM dialog (body or documentElement fallback), ignores calls while open, renders providers or empty fallback, closes on close-button or backdrop click only, and stops keydown propagation.",
    authority: "client/common/page-llm.ts",
  },
  arbitrary: Arbitrary.schema(LlmSignInHistorySchema),
  histories: {
    fixedSeeds: [711],
    runs: 25,
    random: true,
    fixed: [
      { name: "status-ok-strips-providers", history: { base: "", user: "ada", hasBody: true, mode: "statusOk" } },
      { name: "ask-ok-custom-base", history: { base: "/_erga", user: "", hasBody: true, mode: "askOk" } },
      { name: "ask-sign-in-opens-dialog", history: { base: "/_erga", user: "ada", hasBody: false, mode: "askSignIn" } },
      { name: "ask-sign-in-no-providers-in-body", history: { base: "", user: "", hasBody: true, mode: "askSignInNoProviders" } },
      { name: "ask-limit-no-dialog", history: { base: "", user: "", hasBody: true, mode: "askLimit" } },
      { name: "ask-non-json-and-network", history: { base: "", user: "", hasBody: true, mode: "askNonJson" } },
      { name: "ask-network-fail", history: { base: "", user: "", hasBody: true, mode: "askNetworkFail" } },
      { name: "ask-error-no-msg", history: { base: "", user: "", hasBody: true, mode: "askErrorNoMsg" } },
      { name: "op-sign-in-ok", history: { base: "", user: "", hasBody: true, mode: "opSignInOk" } },
      { name: "op-sign-in-fail", history: { base: "", user: "", hasBody: true, mode: "opSignInFail" } },
      { name: "dialog-reuse-open-guard-and-empty", history: { base: "", user: "", hasBody: true, mode: "dialogReuseAndEmpty" } },
    ],
  },
  model: runToyLlmSignIn,
  targets: [
    { name: "real", kind: "real", drive: driveRealLlmSignIn },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runToyLlmSignIn(h)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value as LlmSignInTrace | undefined;
    if (!actual) return violation("client.page-llm.sign-in-dialog.law", "out", "missing out");
    return differs("client.page-llm.sign-in-dialog.law", "out", actual, expected, "page-llm/sign-in-dialog diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-sign-in-dialog-not-opening",
      law: "client.page-llm.sign-in-dialog.law",
      difference: /diverged/,
      history: "ask-sign-in-opens-dialog",
      corrupt: (t) => t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as LlmSignInTrace), dialogOpen: false } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 4: client/inline/authorize.ts
// ============================================================================

const AuthScenarioSchema = Schema.Literals(["countdownLowAndExpiry", "immediateExpiryAndGuards", "copyButtonsAndDebounce"]);
type AuthScenario = typeof AuthScenarioSchema.Type;

function runAuthorizeScenario(scenario: AuthScenario): string[] {
  const bad: string[] = [];
  const clock = makeClock();
  const globals = makeStubGlobals(["document", "window", "navigator", "addEventListener", "removeEventListener"]);
  const copied: string[] = [];
  const winListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();

  const root = new FakeEl("body");
  root.isConnected = true;
  const card = new FakeEl("section");
  card.className = "card approve";
  const leftEl = new FakeEl("span");
  leftEl.id = "handoff-left";
  const btnSpan = new FakeEl("button");
  btnSpan.className = "copy-cmd";
  btnSpan.dataset.cmd = "erga login --code 123";
  const innerSpan = new FakeEl("span");
  innerSpan.textContent = "Copy";
  btnSpan.append(innerSpan);
  const btnPlain = new FakeEl("button");
  btnPlain.className = "copy-cmd";
  btnPlain.dataset.cmd = "";
  btnPlain.textContent = "Copy";
  card.append(leftEl, btnSpan, btnPlain);
  root.append(card);

  const expiredCard = new FakeEl("section");
  expiredCard.className = "card expired";
  const retryBtn = new FakeEl("button");
  retryBtn.className = "copy-cmd";
  retryBtn.dataset.cmd = "erga login --retry";
  retryBtn.textContent = "Copy";
  expiredCard.append(retryBtn);
  const tpl = { content: { firstElementChild: expiredCard } };

  let includeLeft = true;
  let includeCard = true;
  let includeTpl = true;
  let clipboardReject = false;

  globals.set("navigator", {
    clipboard: {
      writeText: (t: string) => {
        copied.push(t);
        return clipboardReject ? Promise.reject(new Error("denied")) : Promise.resolve();
      },
    },
  });
  globals.set("window", {
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
  });
  globals.set("addEventListener", (type: string, fn: () => void) => {
    let set = winListeners.get(type);
    if (!set) winListeners.set(type, (set = new Set()));
    set.add(fn);
  });
  globals.set("removeEventListener", (type: string, fn: () => void) => {
    winListeners.get(type)?.delete(fn);
  });
  globals.set("document", {
    getElementById: (id: string) => {
      if (id == "handoff-left") return includeLeft ? leftEl : null;
      if (id == "handoff-expired") return includeTpl ? tpl : null;
      return null;
    },
    querySelector: (sel: string) => (includeCard ? root.querySelector(sel) : null),
    querySelectorAll: (sel: string) => root.querySelectorAll(sel),
    addEventListener: (type: string, fn: () => void) => {
      let set = docListeners.get(type);
      if (!set) docListeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      docListeners.get(type)?.delete(fn);
    },
  });

  try {
    if (scenario == "countdownLowAndExpiry") {
      authorizePage({ remainingMs: 65_000 });
      checkEq(bad, "initial-1m05s", [leftEl.textContent, leftEl.classList.contains("low")], ["1:05", false]);
      const capturedTick = [...(winListeners.get("pageshow") ?? [])][0]!;
      checkEq(
        bad,
        "listeners-attached",
        [winListeners.get("pageshow")?.size ?? 0, docListeners.get("visibilitychange")?.size ?? 0],
        [1, 1]
      );

      // Advance 34s -> 31s left: NOT low (> 30)!
      clock.advance(34_000);
      checkEq(bad, "at-31s-not-low", [leftEl.textContent, leftEl.classList.contains("low")], ["0:31", false]);

      // Advance 1s -> 30s left: low (<= 30)!
      clock.advance(1_000);
      checkEq(bad, "at-30s-low", [leftEl.textContent, leftEl.classList.contains("low")], ["0:30", true]);

      // Advance 29s -> 1s left via visibilitychange event!
      clock.advance(29_000);
      for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) fn();
      checkEq(bad, "at-1s-zero-padded", [leftEl.textContent, leftEl.classList.contains("low")], ["0:01", true]);

      // Advance 1s -> 0s -> expires, replaces card once, clears interval & removes both listeners, wires replacement copy!
      clock.advance(1_000);
      checkEq(bad, "card-replaced", [root.children[0]?.className, card.isConnected, card.replaceWithCalls], ["card expired", false, 1]);
      checkEq(
        bad,
        "listeners-and-timer-cleaned",
        [winListeners.get("pageshow")?.size ?? 0, docListeners.get("visibilitychange")?.size ?? 0, clock.activeCount()],
        [0, 0, 0]
      );
      capturedTick();
      checkEq(bad, "second-tick-after-expiry-noop", card.replaceWithCalls, 1);
      const replacedBtn = root.children[0]!.querySelector("button.copy-cmd");
      checkEq(bad, "replacement-cloned-deep", !!replacedBtn, true);
      if (replacedBtn) {
        replacedBtn.dispatch("click");
        checkEq(bad, "replacement-copy-wired", [copied, replacedBtn.textContent], [["erga login --retry"], "Copied"]);
        clock.advance(1400);
        checkEq(bad, "replacement-copy-resets", replacedBtn.textContent, "Copy");
      }
    } else if (scenario == "immediateExpiryAndGuards") {
      // remainingMs == null -> wires copy only, starts no timer/listeners.
      authorizePage({ remainingMs: null });
      checkEq(bad, "null-remaining-no-timer", [clock.activeCount(), root.children[0]?.className], [0, "card approve"]);

      // Missing each required DOM element individually -> returns cleanly without timer!
      for (const miss of ["left", "card", "tpl"] as const) {
        includeLeft = miss != "left";
        includeCard = miss != "card";
        includeTpl = miss != "tpl";
        authorizePage({ remainingMs: 5000 });
        checkEq(bad, `missing-${miss}-no-timer`, clock.activeCount(), 0);
      }
      includeLeft = includeCard = includeTpl = true;

      // remainingMs <= 0 -> expires immediately on first tick and NEVER attaches interval/listeners!
      authorizePage({ remainingMs: -500 });
      checkEq(
        bad,
        "immediate-expiry-replaces",
        [root.children[0]?.className, clock.activeCount(), winListeners.get("pageshow")?.size ?? 0],
        ["card expired", 0, 0]
      );
    } else {
      // copyButtonsAndDebounce: wiring twice is idempotent; span vs plain text; 1400ms debounce; disconnected guard; clipboard rejection!
      clipboardReject = true;
      authorizePage({ remainingMs: null });
      authorizePage({ remainingMs: null }); // second call must not double-wire!
      btnSpan.dispatch("click");
      checkEq(bad, "span-copied-once", [copied, innerSpan.textContent], [["erga login --code 123"], "Copied"]);
      // Re-click at 1000ms resets the 1400ms timer so at +1400ms (t=1400) it is STILL "Copied", then resets at t=2400!
      clock.advance(1000);
      btnSpan.dispatch("click");
      clock.advance(400);
      checkEq(bad, "debounce-still-copied-at-1400ms", innerSpan.textContent, "Copied");
      clock.advance(1000);
      checkEq(bad, "debounce-resets-at-2400ms", innerSpan.textContent, "Copy");

      // Empty data-cmd button does NOT call clipboard.writeText, updates button text directly, and respects !isConnected!
      const beforeCopies = copied.length;
      btnPlain.dispatch("click");
      checkEq(bad, "empty-cmd-no-clipboard", [copied.length, btnPlain.textContent], [beforeCopies, "Copied"]);
      btnPlain.isConnected = false;
      clock.advance(1400);
      checkEq(bad, "disconnected-btn-not-reset", btnPlain.textContent, "Copied");
    }
  } finally {
    globals.restore();
    clock.restore();
  }
  return bad;
}

defineOracle<{ scenario: AuthScenario }, { scenario: AuthScenario }, null>({
  id: "client.authorize.countdown-and-copy",
  owns: ["client/inline/authorize.ts"],
  law: {
    id: "client.authorize.countdown-and-copy.law",
    statement:
      "authorizePage formats countdown m:ss, sets .low iff <=30 s, replaces section.card.approve with #handoff-expired once on expiry while clearing its interval and pageshow/visibilitychange listeners and wiring copy buttons on the replacement, handles null/missing DOM/<=0 remainingMs cleanly, and wires copy buttons idempotently with 1400 ms debounced reset and isConnected guard.",
    authority: "client/inline/authorize.ts",
  },
  histories: {
    fixed: [
      { name: "countdown-low-and-expiry", history: { scenario: "countdownLowAndExpiry" } },
      { name: "immediate-expiry-and-guards", history: { scenario: "immediateExpiryAndGuards" } },
      { name: "copy-buttons-and-debounce", history: { scenario: "copyButtonsAndDebounce" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: (h, obs) => obs("failures", runAuthorizeScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.authorize.countdown-and-copy.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-uncleaned-expiry-listeners",
      law: "client.authorize.countdown-and-copy.law",
      difference: /listeners-and-timer-cleaned/,
      history: "countdown-low-and-expiry",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["listeners-and-timer-cleaned: got [1,1,1]"] } : o)),
    },
  ],
  determinism: true,
});
