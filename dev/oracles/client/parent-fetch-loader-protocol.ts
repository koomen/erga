// Oracle for client/inline/parent-fetch-loader.ts:
//   1. `client.parent-fetch-loader.redirect-and-origin`: differential real-vs-toy law for top-level/nested
//      redirect sanitization & erga-* query stripping, 4-in-5s reload-loop guard + persistence, and strict
//      allowedParent(origin) checks (fixed appOrigin & localhost/127.0.0.1 port matching).
//   2. `client.parent-fetch-loader.protocol`: virtual-clock protocol law for no-SW/blocked errors, a worker
//      not active in time asking the window to load the frame again (erga-pf-retry), controlled vs uncontrolled /erga-sw.js registration, waitActive (installing/waiting/reg.active/
//      ready.active/redundant/4s-timeout controller preference), offline getRegistration("/") fallback, 21-ping
//      cap, port dedup, controller swap before ack, oncontrollerchange guards, and 1500 ms fallback reload.
// Imported by dev/oracles/client/parent-fetch-offline-laws.ts.

import { Arbitrary, Schema } from "effect";
import parentFetchLoader from "../../../client/inline/parent-fetch-loader.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { BASE_NOW, checkEq, settleMicro } from "./parent-fetch-sw-protocol.ts";

// ============================================================================
// Shared Virtual Browser Clock + Storage + Globals Stub
// ============================================================================

export function makeClock() {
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
    advance: async (ms: number) => {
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
        await settleMicro(16);
      }
      now = target;
      await settleMicro(16);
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

export function makeStorage(initial: Record<string, string> = {}, throws = false): Storage & { data: Record<string, string> } {
  const data: Record<string, string> = { ...initial };
  const target: Record<string, unknown> = {
    data,
    get length() {
      return Object.keys(data).length;
    },
    key(i: number) {
      return Object.keys(data)[i] ?? null;
    },
    getItem(k: string) {
      if (throws) throw new Error("storage blocked");
      return Object.hasOwn(data, k) ? data[k]! : null;
    },
    setItem(k: string, v: string) {
      if (throws) throw new Error("storage blocked");
      data[k] = String(v);
    },
    removeItem(k: string) {
      if (throws) throw new Error("storage blocked");
      delete data[k];
    },
    clear() {
      if (throws) throw new Error("storage blocked");
      for (const k of Object.keys(data)) delete data[k];
    },
  };
  return new Proxy(target, {
    ownKeys: () => (throws ? [] : Object.keys(data)),
    getOwnPropertyDescriptor: (_, prop) =>
      typeof prop == "string" && Object.hasOwn(data, prop) ? { enumerable: true, configurable: true, value: data[prop] } : undefined,
    get: (t, prop) => (prop in t ? t[prop as string] : typeof prop == "string" ? data[prop] : undefined),
  }) as unknown as Storage & { data: Record<string, string> };
}

export function makeStubGlobals(keys: readonly string[]) {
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

interface FakeMsgPort {
  onmessage: ((ev: MessageEvent) => void) | null;
  sent: unknown[];
  postMessage(msg: unknown): void;
}

class FakeMessageChannel {
  readonly port1: FakeMsgPort;
  readonly port2: FakeMsgPort;
  constructor() {
    const p1: FakeMsgPort = {
      onmessage: null,
      sent: [],
      postMessage(msg: unknown) {
        p1.sent.push(msg);
        p2.onmessage?.({ data: msg } as MessageEvent);
      },
    };
    const p2: FakeMsgPort = {
      onmessage: null,
      sent: [],
      postMessage(msg: unknown) {
        p2.sent.push(msg);
        p1.onmessage?.({ data: msg } as MessageEvent);
      },
    };
    this.port1 = p1;
    this.port2 = p2;
  }
}

interface FakeSwWorker {
  readonly id: string;
  state: string;
  onstatechange: (() => void) | null;
  readonly posted: { msg: unknown; transfer?: unknown[] }[];
  postMessage(msg: unknown, transfer?: unknown[]): void;
  setState(s: string): void;
}

function makeFakeSwWorker(id: string, initialState = "activated"): FakeSwWorker {
  const w: FakeSwWorker = {
    id,
    state: initialState,
    onstatechange: null,
    posted: [],
    postMessage(msg: unknown, transfer?: unknown[]) {
      w.posted.push({ msg, transfer });
    },
    setState(s: string) {
      w.state = s;
      w.onstatechange?.();
    },
  };
  return w;
}

// ============================================================================
// Law 1: Redirect sanitization, loop breaker & allowedParent
// ============================================================================

const LoaderRedirectCaseSchema = Schema.Struct({
  framing: Schema.Literals(["topLevel", "nested", "directChild"]),
  appOrigin: Schema.Literals(["", "https://app.example.com"]),
  localPort: Schema.Literals(["", ":3000"]),
  pageUrl: Schema.Literals([
    "https://pages.example.net/ada/notes/?erga-pass=tok&erga-x=1&tab=2#sec",
    "https://pages.example.net//evil.example/steal?erga-a=1",
    "https://pages.example.net/erga-loader?erga-k=9&v=1",
    "http://localhost:3000/ada/notes/page.html?k=1#h",
    "http://127.0.0.1:3000/ada/notes/?erga-t=x",
  ]),
  incomingOrigin: Schema.Literals([
    "https://app.example.com",
    "https://evil.example.com",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:9999",
    "ftp://localhost:3000",
    "not-a-url",
  ]),
  fromParent: Schema.Boolean,
  loopCount: Schema.Literals([0, 3, 4]),
  loopAgeMs: Schema.Literals([1000, 4999, 5000]),
  sameLoopHref: Schema.Boolean,
});
type LoaderCase = typeof LoaderRedirectCaseSchema.Type;

interface LoaderCaseOutcome {
  readonly redirectedTo: string | null;
  readonly bootPosted: boolean;
  readonly bootTarget: string | null;
  readonly failedText: string | null;
  readonly errorPosted: boolean;
  readonly storedLoopCount: number | null;
  readonly portAccepted: boolean;
  readonly reloaded: boolean;
}

function specLoaderCase(c: LoaderCase): LoaderCaseOutcome {
  const u = new URL(c.pageUrl);
  if (c.framing != "directChild") {
    const origin = c.appOrigin || `${u.protocol}//${u.hostname == "localhost" ? "127.0.0.1" : "localhost"}${c.localPort}`;
    const raw = u.pathname;
    const path = raw.startsWith("/") && !raw.startsWith("//") && raw != "/erga-loader" ? raw : "/";
    const q = new URLSearchParams(u.search);
    for (const k of [...q.keys()]) if (k.startsWith("erga-")) q.delete(k);
    const qs = q.toString();
    return {
      redirectedTo: `${origin}${path}${qs ? `?${qs}` : ""}${u.hash}`,
      bootPosted: false,
      bootTarget: null,
      failedText: null,
      errorPosted: false,
      storedLoopCount: c.loopCount > 0 ? c.loopCount : null,
      portAccepted: false,
      reloaded: false,
    };
  }
  const target = c.appOrigin || "*";
  const recent = c.sameLoopHref && c.loopAgeMs < 5000 ? c.loopCount : 0;
  if (recent >= 4) {
    return {
      redirectedTo: null,
      bootPosted: true,
      bootTarget: target,
      failedText: "The service worker could not take control.",
      errorPosted: true,
      storedLoopCount: null,
      portAccepted: false,
      reloaded: false,
    };
  }
  let originOk = false;
  if (c.appOrigin) originOk = c.incomingOrigin == c.appOrigin;
  else {
    try {
      const iu = new URL(c.incomingOrigin);
      originOk = /^https?:$/.test(iu.protocol) && (iu.hostname == "localhost" || iu.hostname == "127.0.0.1") && iu.port == u.port;
    } catch {
      originOk = false;
    }
  }
  const accepted = c.fromParent && originOk;
  return {
    redirectedTo: null,
    bootPosted: true,
    bootTarget: target,
    failedText: null,
    errorPosted: false,
    storedLoopCount: recent + 1,
    portAccepted: accepted,
    reloaded: accepted,
  };
}

function mountLoaderEnv(opts: {
  url: string;
  framing?: "topLevel" | "nested" | "directChild";
  sw?: unknown;
  sessionData?: Record<string, string>;
  sessionThrows?: boolean;
}) {
  const clock = makeClock();
  const globals = makeStubGlobals([
    "window",
    "parent",
    "top",
    "location",
    "document",
    "navigator",
    "sessionStorage",
    "addEventListener",
    "removeEventListener",
    "MessageChannel",
  ]);
  const u = new URL(opts.url);
  let replacedWith: string | null = null;
  let reloadCount = 0;
  const loc = {
    href: u.href,
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port,
    pathname: u.pathname,
    search: u.search,
    hash: u.hash,
    replace(dest: string) {
      replacedWith = dest;
    },
    reload() {
      reloadCount++;
    },
  };
  const bodyChildren: { tag: string; textContent: string }[] = [];
  const doc = {
    createElement(tag: string) {
      return { tag, textContent: "" };
    },
    body: {
      replaceChildren(...nodes: { tag: string; textContent: string }[]) {
        bodyChildren.length = 0;
        bodyChildren.push(...nodes);
      },
    },
  };
  const parentPosts: { msg: unknown; target: string }[] = [];
  const winObj: Record<string, unknown> = { id: "win" };
  const parentObj = {
    id: "parent",
    postMessage(msg: unknown, target: string) {
      parentPosts.push({ msg, target });
    },
  };
  const topObj = opts.framing == "nested" ? { id: "outer-top" } : opts.framing == "topLevel" ? winObj : parentObj;
  const msgListeners = new Set<(e: MessageEvent) => void>();
  const ss = makeStorage(opts.sessionData ?? {}, opts.sessionThrows ?? false);

  globals.set("window", winObj);
  globals.set("parent", opts.framing == "topLevel" ? winObj : parentObj);
  globals.set("top", topObj);
  globals.set("location", loc);
  globals.set("document", doc);
  globals.set("navigator", { serviceWorker: opts.sw });
  globals.set("sessionStorage", ss);
  globals.set("MessageChannel", FakeMessageChannel);
  globals.set("addEventListener", (type: string, fn: (e: MessageEvent) => void) => {
    if (type == "message") msgListeners.add(fn);
  });
  globals.set("removeEventListener", (type: string, fn: (e: MessageEvent) => void) => {
    if (type == "message") msgListeners.delete(fn);
  });

  return {
    clock,
    ss,
    parentObj,
    parentPosts,
    bodyChildren,
    msgListeners,
    get replacedWith() {
      return replacedWith;
    },
    get reloadCount() {
      return reloadCount;
    },
    fireMessage: (ev: { source: unknown; origin: string; data: unknown; ports?: unknown[] }) => {
      for (const fn of [...msgListeners]) fn(ev as unknown as MessageEvent);
    },
    restore: () => {
      globals.restore();
      clock.restore();
    },
  };
}

async function driveRealLoaderCase(c: LoaderCase, observe: (cp: string, v: unknown) => void): Promise<void> {
  const swActive = makeFakeSwWorker("sw-1", "activated");
  const swc = {
    controller: swActive,
    oncontrollerchange: null as (() => void) | null,
    register: async () => ({ active: swActive, installing: null, waiting: null }),
    getRegistration: async () => ({ active: swActive }),
    ready: Promise.resolve({ active: swActive }),
  };
  const sessionData: Record<string, string> = {};
  if (c.loopCount > 0) {
    const loopUrl = c.sameLoopHref ? new URL(c.pageUrl).href : "https://pages.example.net/other/";
    sessionData["erga:pf-loop"] = JSON.stringify([loopUrl, BASE_NOW - c.loopAgeMs, c.loopCount]);
  }
  const env = mountLoaderEnv({ url: c.pageUrl, framing: c.framing, sw: swc, sessionData });
  try {
    parentFetchLoader(c.appOrigin, c.localPort);
    await settleMicro(24);
    env.fireMessage({
      source: c.fromParent ? env.parentObj : { id: "other" },
      origin: c.incomingOrigin,
      data: { type: "erga-pf-port" },
      ports: [{ id: "incoming-port" }],
    });
    await settleMicro(24);
    if (swActive.posted.length > 0) {
      (swActive.posted[0]!.transfer?.[1] as FakeMsgPort | undefined)?.postMessage("ok");
      await settleMicro(16);
    }
    const boot = env.parentPosts.find((p) => (p.msg as { type?: string })?.type == "erga-pf-boot");
    const errPost = env.parentPosts.some((p) => (p.msg as { type?: string })?.type == "erga-pf-error");
    const rawLoop = env.ss.getItem("erga:pf-loop");
    const parsedLoop = rawLoop ? (JSON.parse(rawLoop) as [string, number, number]) : null;
    observe("outcome", {
      redirectedTo: env.replacedWith,
      bootPosted: boot != null,
      bootTarget: boot?.target ?? null,
      failedText: env.bodyChildren[1]?.textContent ?? null,
      errorPosted: errPost,
      storedLoopCount: parsedLoop ? parsedLoop[2] : null,
      portAccepted: swActive.posted.length > 0,
      reloaded: env.reloadCount > 0,
    } satisfies LoaderCaseOutcome);
  } finally {
    env.restore();
  }
}

defineOracle<LoaderCase, LoaderCase, LoaderCaseOutcome>({
  id: "client.parent-fetch-loader.redirect-and-origin",
  owns: ["client/inline/parent-fetch-loader.ts"],
  law: {
    id: "client.parent-fetch-loader.redirect-and-origin.law",
    statement:
      "parentFetchLoader redirects top-level and nested frames to appOrigin (or swapped localhost/127.0.0.1 + localPort), blocking protocol-relative // paths and /erga-loader while stripping all erga-* query params and preserving hash; enforces the 4-in-5s reload loop breaker; and accepts erga-pf-port strictly from parent + allowedParent(origin).",
    authority: "client/inline/parent-fetch-loader.ts",
  },
  arbitrary: Arbitrary.schema(LoaderRedirectCaseSchema),
  histories: {
    fixedSeeds: [601, 602],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "top-level-strips-erga-query-and-blocks-double-slash",
        history: {
          framing: "topLevel",
          appOrigin: "https://app.example.com",
          localPort: "",
          pageUrl: "https://pages.example.net//evil.example/steal?erga-a=1",
          incomingOrigin: "https://app.example.com",
          fromParent: true,
          loopCount: 0,
          loopAgeMs: 1000,
          sameLoopHref: true,
        },
      },
      {
        name: "nested-frame-swaps-localhost-and-strips-erga-loader",
        history: {
          framing: "nested",
          appOrigin: "",
          localPort: ":3000",
          pageUrl: "http://localhost:3000/ada/notes/page.html?k=1#h",
          incomingOrigin: "http://127.0.0.1:3000",
          fromParent: true,
          loopCount: 0,
          loopAgeMs: 1000,
          sameLoopHref: true,
        },
      },
      {
        name: "loop-breaker-boundary-4-within-5s",
        history: {
          framing: "directChild",
          appOrigin: "https://app.example.com",
          localPort: "",
          pageUrl: "https://pages.example.net/ada/notes/?erga-pass=tok&erga-x=1&tab=2#sec",
          incomingOrigin: "https://app.example.com",
          fromParent: true,
          loopCount: 4,
          loopAgeMs: 4999,
          sameLoopHref: true,
        },
      },
      {
        name: "local-dev-allows-localhost-same-port",
        history: {
          framing: "directChild",
          appOrigin: "",
          localPort: ":3000",
          pageUrl: "http://127.0.0.1:3000/ada/notes/?erga-t=x",
          incomingOrigin: "http://localhost:3000",
          fromParent: true,
          loopCount: 3,
          loopAgeMs: 4999,
          sameLoopHref: true,
        },
      },
      {
        name: "local-dev-allows-127-same-port",
        history: {
          framing: "directChild",
          appOrigin: "",
          localPort: ":3000",
          pageUrl: "http://localhost:3000/ada/notes/page.html?k=1#h",
          incomingOrigin: "http://127.0.0.1:3000",
          fromParent: true,
          loopCount: 0,
          loopAgeMs: 1000,
          sameLoopHref: true,
        },
      },
      {
        name: "local-dev-rejects-wrong-port-and-invalid-url",
        history: {
          framing: "directChild",
          appOrigin: "",
          localPort: ":3000",
          pageUrl: "http://127.0.0.1:3000/ada/notes/?erga-t=x",
          incomingOrigin: "http://localhost:9999",
          fromParent: true,
          loopCount: 4,
          loopAgeMs: 5000,
          sameLoopHref: true,
        },
      },
    ],
  },
  model: specLoaderCase,
  targets: [
    { name: "real", kind: "real", drive: driveRealLoaderCase },
    { name: "toy", kind: "toy", drive: async (c, observe) => observe("outcome", specLoaderCase(c)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "outcome")?.value },
  check: (_c, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "outcome")?.value as LoaderCaseOutcome | undefined;
    if (!actual) return violation("client.parent-fetch-loader.redirect-and-origin.law", "outcome", "missing outcome");
    return differs("client.parent-fetch-loader.redirect-and-origin.law", "outcome", actual, expected, "loader outcome diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-foreign-origin-port-accepted",
      law: "client.parent-fetch-loader.redirect-and-origin.law",
      difference: /diverged/,
      history: "local-dev-rejects-wrong-port-and-invalid-url",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as LoaderCaseOutcome), portAccepted: true, reloaded: true } } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: SW acquisition, waitActive, handshake, ping cap & oncontrollerchange
// ============================================================================

type LoaderProtoScenario = "noSwAndFailureBranches" | "waitActiveAndOfflineFallback" | "handshakeAckTimeoutPingAndCtrlChange";

async function runLoaderProtocol(scenario: LoaderProtoScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "noSwAndFailureBranches") {
    const e1 = mountLoaderEnv({ url: "https://pages.example.net/ada/notes/", framing: "directChild", sw: undefined });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(16);
      checkEq(
        bad,
        "no-sw-tags-and-text",
        e1.bodyChildren.map((n) => [n.tag, n.textContent]),
        [
          ["h1", "This browser can't open documents"],
          ["p", "Service workers are required."],
        ]
      );
      checkEq(
        bad,
        "no-sw-posted",
        e1.parentPosts.map((p) => (p.msg as { type?: string })?.type),
        ["erga-pf-boot", "erga-pf-error"]
      );
    } finally {
      e1.restore();
    }

    const regUrls: string[] = [];
    const e2 = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: null,
        register: async (u: string) => {
          regUrls.push(u);
          throw new Error("blocked");
        },
        getRegistration: async () => null,
        ready: Promise.resolve({ active: null }),
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      checkEq(bad, "blocked-sw-and-url", [regUrls, e2.bodyChildren[1]?.textContent], [["/erga-sw.js"], "The service worker was blocked."]);
    } finally {
      e2.restore();
    }

    const e3 = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: null,
        register: async () => ({ active: null, installing: null, waiting: null }),
        getRegistration: async () => null,
        ready: Promise.resolve({ active: null }),
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      // No worker active: the window loads the frame again (erga-pf-retry), and the page shows no error of its own.
      checkEq(
        bad,
        "no-active-sw-retry",
        [e3.bodyChildren.length, e3.parentPosts.map((p) => (p.msg as { type?: string })?.type).at(-1)],
        [0, "erga-pf-retry"]
      );
    } finally {
      e3.restore();
    }

    // Controlled fast-path: announces ready BEFORE background register("/erga-sw.js") even resolves!
    const bgUrls: string[] = [];
    const wCtrl = makeFakeSwWorker("ctrl", "activated");
    const e4 = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: wCtrl,
        oncontrollerchange: null,
        register: (u: string) => {
          bgUrls.push(u);
          return new Promise(() => {}); // intentionally unresolved
        },
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(16);
      checkEq(
        bad,
        "controlled-fast-path-and-bg-url",
        [bgUrls, e4.parentPosts.some((p) => (p.msg as { type?: string })?.type == "erga-pf-ready")],
        [["/erga-sw.js"], true]
      );
    } finally {
      e4.restore();
    }
    return bad;
  }

  if (scenario == "waitActiveAndOfflineFallback") {
    // 1. Installing worker activates -> preferred over stale reg.active!
    const wInstalling = makeFakeSwWorker("installing", "installing");
    const wOld = makeFakeSwWorker("old", "activated");
    const e1 = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: null,
        register: async () => ({ installing: wInstalling, waiting: null, active: wOld }),
        getRegistration: async () => null,
        ready: Promise.resolve({ active: wOld }),
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      checkEq(
        bad,
        "not-ready-while-installing",
        e1.parentPosts.some((p) => (p.msg as { type?: string })?.type == "erga-pf-ready"),
        false
      );
      wInstalling.setState("activated");
      await settleMicro(24);
      e1.fireMessage({ source: e1.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p" }] });
      checkEq(bad, "port-sent-to-newly-activated", [wInstalling.posted.length, wOld.posted.length], [1, 0]);
    } finally {
      e1.restore();
    }

    // 2. Waiting worker turns redundant -> falls back to reg.active; no installing/waiting with reg.active uses reg.active over ready.active!
    const wWait = makeFakeSwWorker("wait", "installed");
    const wActive = makeFakeSwWorker("active", "activated");
    const e2 = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: null,
        register: async () => ({ installing: null, waiting: wWait, active: wActive }),
        getRegistration: async () => null,
        ready: Promise.resolve({ active: null }),
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      wWait.setState("redundant");
      await settleMicro(24);
      e2.fireMessage({ source: e2.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p" }] });
      checkEq(bad, "redundant-fell-back-to-active", [wActive.posted.length, wWait.posted.length], [1, 0]);
    } finally {
      e2.restore();
    }

    // 2b. No installing/waiting: reg.active preferred over swc.ready.active; when reg.active is null, uses swc.ready.active!
    const wRegAct = makeFakeSwWorker("reg-act", "activated");
    const wReadyAct = makeFakeSwWorker("ready-act", "activated");
    const e2b = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: null,
        register: async () => ({ installing: null, waiting: null, active: wRegAct }),
        getRegistration: async () => null,
        ready: Promise.resolve({ active: wReadyAct }),
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      e2b.fireMessage({ source: e2b.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p" }] });
      checkEq(bad, "reg-active-over-ready", [wRegAct.posted.length, wReadyAct.posted.length], [1, 0]);
    } finally {
      e2b.restore();
    }
    const e2c = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: null,
        register: async () => ({ installing: null, waiting: null, active: null }),
        getRegistration: async () => null,
        ready: Promise.resolve({ active: wReadyAct }),
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      e2c.fireMessage({ source: e2c.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p" }] });
      checkEq(bad, "ready-active-when-reg-active-null", wReadyAct.posted.length, 1);
    } finally {
      e2c.restore();
    }

    // 3. Installing worker stalls -> 4000ms timeout resolves to swc.controller over reg.active!
    const wStuck = makeFakeSwWorker("stuck", "installing");
    const wCtrlLate = makeFakeSwWorker("ctrl-late", "activated");
    const wFallback = makeFakeSwWorker("fb", "activated");
    const sw3 = {
      controller: null as FakeSwWorker | null,
      register: async () => ({ installing: wStuck, waiting: null, active: wFallback }),
      getRegistration: async () => null,
      ready: Promise.resolve({ active: wFallback }),
    };
    const e3 = mountLoaderEnv({ url: "https://pages.example.net/ada/notes/", framing: "directChild", sw: sw3 });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      await e3.clock.advance(3999);
      checkEq(
        bad,
        "still-waiting-at-3999ms",
        e3.parentPosts.some((p) => (p.msg as { type?: string })?.type == "erga-pf-ready"),
        false
      );
      sw3.controller = wCtrlLate;
      await e3.clock.advance(1);
      e3.fireMessage({ source: e3.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p" }] });
      checkEq(bad, "timeout-picked-controller", [wCtrlLate.posted.length, wFallback.posted.length], [1, 0]);
    } finally {
      e3.restore();
    }

    // 3b. Installing worker stalls with controller == null -> 4000ms timeout falls back to reg.active!
    const wStuck2 = makeFakeSwWorker("stuck2", "installing");
    const wFb2 = makeFakeSwWorker("fb2", "activated");
    const e3b = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: null,
        register: async () => ({ installing: wStuck2, waiting: null, active: wFb2 }),
        getRegistration: async () => null,
        ready: Promise.resolve({ active: null }),
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      await e3b.clock.advance(4000);
      e3b.fireMessage({ source: e3b.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p" }] });
      checkEq(bad, "timeout-null-ctrl-fell-back-to-reg-active", wFb2.posted.length, 1);
    } finally {
      e3b.restore();
    }

    // 4. Offline register() throws -> reuses existing active from getRegistration("/")!
    const wOffline = makeFakeSwWorker("offline-sw", "activated");
    const e4 = mountLoaderEnv({
      url: "https://pages.example.net/ada/notes/",
      framing: "directChild",
      sw: {
        controller: null,
        register: async () => {
          throw new TypeError("offline");
        },
        getRegistration: async (scope: string) => (scope == "/" ? { active: wOffline } : null),
        ready: Promise.resolve({ active: null }),
      },
    });
    try {
      parentFetchLoader("https://app.example.com");
      await settleMicro(24);
      checkEq(
        bad,
        "offline-reused-active",
        e4.parentPosts.some((p) => (p.msg as { type?: string })?.type == "erga-pf-ready"),
        true
      );
    } finally {
      e4.restore();
    }
    return bad;
  }

  // handshakeAckTimeoutPingAndCtrlChange
  const w1 = makeFakeSwWorker("w1", "activated");
  const w2 = makeFakeSwWorker("w2", "activated");
  const swc = {
    controller: w1 as FakeSwWorker | null,
    oncontrollerchange: null as (() => void) | null,
    register: async () => {
      throw new Error("bg update ignored");
    },
    getRegistration: async () => ({ active: w1 }),
    ready: Promise.resolve({ active: w1 }),
  };
  const env = mountLoaderEnv({ url: "https://pages.example.net/ada/notes/", framing: "directChild", sw: swc });
  const readies = () => env.parentPosts.filter((p) => (p.msg as { type?: string })?.type == "erga-pf-ready").length;
  try {
    parentFetchLoader("https://app.example.com");
    await settleMicro(24);
    await env.clock.advance(250 * 25);
    checkEq(bad, "ping-cap-21-readies", readies(), 21);
    // Every repeat says the same ask, by its number: the viewer answers an ask one time.
    const asks = () =>
      env.parentPosts
        .map((p) => p.msg as { type?: string; ask?: unknown })
        .filter((m) => m.type == "erga-pf-ready")
        .map((m) => m.ask);
    checkEq(bad, "pings-repeat-one-ask", [new Set(asks()).size, Number.isInteger(asks()[0])], [1, true]);

    // onCtrl with controller == null does NOT announce.
    swc.controller = null;
    swc.oncontrollerchange?.();
    checkEq(bad, "onCtrl-null-controller-noop", readies(), 21);
    swc.controller = w1;

    // Non-port / missing-port ignored.
    env.fireMessage({ source: env.parentObj, origin: "https://app.example.com", data: { type: "other" }, ports: [{ id: "x" }] });
    env.fireMessage({ source: env.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [] });
    checkEq(bad, "ignored-bad-port-msgs", w1.posted.length, 0);

    // First valid port -> sends to w1; duplicate to same dest deduped; onCtrl with SAME controller w1 is a no-op (no ready).
    env.fireMessage({ source: env.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p1" }] });
    env.fireMessage({
      source: env.parentObj,
      origin: "https://app.example.com",
      data: { type: "erga-pf-port" },
      ports: [{ id: "p1-dup" }],
    });
    swc.oncontrollerchange?.();
    checkEq(bad, "deduped-and-same-ctrl-noop", [w1.posted.length, readies()], [1, 21]);

    // Controller swaps to w2 while reloading is STILL true: a new port message targets dest=w2 != portSentTo(w1) and MUST be sent!
    const w3 = makeFakeSwWorker("w3", "activated");
    swc.controller = w3;
    env.fireMessage({ source: env.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p-w3" }] });
    checkEq(bad, "new-dest-accepted-while-reloading", w3.posted.length, 1);

    // Controller swaps to w2 BEFORE w3's ack arrives -> go() invokes onCtrl (re-announces ready, no reload yet!).
    swc.controller = w2;
    (w3.posted[0]!.transfer![1] as FakeMsgPort).postMessage("ok");
    await settleMicro(16);
    checkEq(bad, "controller-swap-before-ack-reannounced-no-reload", [env.reloadCount, readies()], [0, 22]);
    checkEq(bad, "a-new-worker-is-a-new-ask", (asks()[21] as number) - (asks()[0] as number), 1);

    // Send port to new controller w2, do NOT ack -> 1500ms fallback timeout calls loc.reload() and cleans listeners!
    env.fireMessage({ source: env.parentObj, origin: "https://app.example.com", data: { type: "erga-pf-port" }, ports: [{ id: "p2" }] });
    checkEq(bad, "sent-to-w2", w2.posted.length, 1);
    await env.clock.advance(1499);
    checkEq(bad, "no-reload-at-1499ms", env.reloadCount, 0);
    await env.clock.advance(1);
    checkEq(
      bad,
      "reloaded-at-1500ms-and-cleaned-listeners",
      [env.reloadCount, env.msgListeners.size, swc.oncontrollerchange],
      [1, 0, null]
    );
  } finally {
    env.restore();
  }
  return bad;
}

defineOracle<{ scenario: LoaderProtoScenario }, { scenario: LoaderProtoScenario }, null>({
  id: "client.parent-fetch-loader.protocol",
  owns: ["client/inline/parent-fetch-loader.ts"],
  law: {
    id: "client.parent-fetch-loader.protocol.law",
    statement:
      "parentFetchLoader reports no-SW/blocked errors with h1/p and erga-pf-error, asks the window to load again (erga-pf-retry) when no worker is active in time, prefers installing/waiting SW over stale active (using reg.active, ready.active, redundant fallback, or 4000 ms controller-preferring timeout), reuses active registration offline, caps erga-pf-ready pings at 21, each with its ask's number (a new one for a new worker), deduplicates port handoff, re-announces on controller swap, and reloads on ack or 1500 ms fallback while removing listeners.",
    authority: "client/inline/parent-fetch-loader.ts",
  },
  histories: {
    fixed: [
      { name: "no-sw-and-failure-branches", history: { scenario: "noSwAndFailureBranches" } },
      { name: "wait-active-and-offline-fallback", history: { scenario: "waitActiveAndOfflineFallback" } },
      { name: "handshake-ack-timeout-ping-and-ctrl-change", history: { scenario: "handshakeAckTimeoutPingAndCtrlChange" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runLoaderProtocol(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.parent-fetch-loader.protocol.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-missing-reload-fallback",
      law: "client.parent-fetch-loader.protocol.law",
      difference: /reloaded-at-1500ms/,
      history: "handshake-ack-timeout-ping-and-ctrl-change",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["reloaded-at-1500ms: got 0, expected 1"] } : o)),
    },
  ],
  determinism: true,
});
