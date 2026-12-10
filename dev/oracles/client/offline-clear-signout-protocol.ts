// Oracle for client/inline/offline-clear.ts and client/inline/sign-out.ts:
//   1. `client.offline-clear.target-and-wipe`: differential real-vs-toy law for strict target-origin
//      derivation (appOrigin or validated localhost/127.0.0.1 ancestor/referrer, never wildcard), SW
//      erga-pf-clear delivery, clearOffline() wipe, and erga-cleared reply.
//   2. `client.sign-out.offline-wipe-and-barrier`: panel/draft/quick-search wipe, strict ORIGINS_KEY
//      regex filtering, hidden <iframe> /erga-clear mounting, spoofed-origin and wrong-type rejection,
//      multi-origin completion barrier (verified with clearOffline already settled AND held), 4000 ms
//      timeout fallback, ORIGINS_KEY deletion, and safe redirect under empty/corrupted/throwing storage.
// Imported by dev/oracles/client/client-parent-fetch-offline.oracle.test.ts.
//
// Survivors: 19 of the 25 faults that gaps.ts plants in sign-out.ts are caught. The other 6 give the same result:
//   - `?? "[]"` as "" or as nothing (2): with no list kept, JSON.parse then fails or `.filter` of null does; the
//     catch around it leaves the origins empty, as "[]" does.
//   - `return resolve()` and `return f` as undefined (2): resolve() and the frame are made all the same, and no
//     caller reads what comes back.
//   - `if (... || !left.delete(e.origin)) return` as if (false) (1): the tool still runs the test, so the origin is
//     still taken out; going on then resolves only when no origin is left, which has resolved already.
//   - `o + CLEAR_PATH` (1): the tool plants a fault only in a sum of numbers, never in the joining of two texts. The
//     first history reads each frame's whole address all the same.

import { Arbitrary, Schema } from "effect";
import { KEPT } from "../../../client/common/quick-search.ts";
import offlineClear from "../../../client/inline/offline-clear.ts";
import signOut from "../../../client/inline/sign-out.ts";
import {
  CLEAR_PATH,
  DOC_FILES_CACHE,
  KEPT_DB,
  LOADER_CACHE,
  OFFLINE_CACHE,
  ORIGINS_KEY,
  SIGNED_OUT,
  WORKER_PATH,
} from "../../../shared/offline.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { makeClock, makeStorage, makeStubGlobals } from "./parent-fetch-loader-protocol.ts";
import { checkEq, settleMicro } from "./parent-fetch-sw-protocol.ts";

class FakeIdbOpenReq {
  result = { close: () => {} };
  onsuccess: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onblocked: (() => void) | null = null;
}

function makeFakeIdb(dbs: Set<string>) {
  const open = (name: string) => {
    const req = new FakeIdbOpenReq();
    dbs.add(name);
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  const deleteDatabase = (name: string) => {
    const req = new FakeIdbOpenReq();
    dbs.delete(name);
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  return {
    open,
    deleteDatabase,
    databases: async () => [...dbs].map((name) => ({ name })),
  };
}

// ============================================================================
// Law 1: client/inline/offline-clear.ts
// ============================================================================

const ClearTargetCaseSchema = Schema.Struct({
  appOrigin: Schema.Literals(["", "https://app.example.com"]),
  localPort: Schema.Literals(["", ":3000"]),
  ancestorOrigin: Schema.NullOr(
    Schema.Literals(["http://127.0.0.1:4123", "http://localhost:3000", "https://evil.example.com", "http://localhost.evil.com"])
  ),
  referrer: Schema.Literals([
    "",
    "http://127.0.0.1:4567/auth/logout",
    "http://localhost/auth/logout",
    "https://evil.example.com/auth/logout",
  ]),
  hasController: Schema.Boolean,
  controllerThrows: Schema.Boolean,
});
type ClearCase = typeof ClearTargetCaseSchema.Type;

interface ClearOutcome {
  readonly swClearSent: boolean;
  readonly clearedCaches: boolean;
  readonly targetOrigin: string;
  readonly clearedType: string;
}

function specClearCase(c: ClearCase): ClearOutcome {
  const anc = !c.appOrigin && c.ancestorOrigin;
  const src = anc || c.referrer;
  const ref = !c.appOrigin && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.exec(src);
  const targetOrigin = c.appOrigin || (ref ? `http://${ref[1]}${ref[2] ?? ""}` : `http://localhost${c.localPort}`);
  return {
    swClearSent: c.hasController && !c.controllerThrows,
    clearedCaches: true,
    targetOrigin,
    clearedType: "erga-cleared",
  };
}

async function driveRealOfflineClear(c: ClearCase, observe: (cp: string, v: unknown) => void): Promise<void> {
  const globals = makeStubGlobals([
    "navigator",
    "location",
    "document",
    "parent",
    "caches",
    "indexedDB",
    "IDBOpenDBRequest",
    "localStorage",
  ]);
  const dbs = new Set<string>([KEPT_DB]);
  const deletedCaches: string[] = [];
  const unregistered: string[] = [];
  const swPosted: unknown[] = [];
  const parentPosted: { msg: unknown; target: string }[] = [];

  globals.set("localStorage", makeStorage());
  globals.set("IDBOpenDBRequest", FakeIdbOpenReq);
  globals.set("indexedDB", makeFakeIdb(dbs));
  globals.set("caches", {
    delete: async (name: string) => {
      deletedCaches.push(name);
      return true;
    },
  });
  globals.set("navigator", {
    serviceWorker: {
      controller: c.hasController
        ? {
            postMessage(msg: unknown) {
              if (c.controllerThrows) throw new Error("boom");
              swPosted.push(msg);
            },
          }
        : null,
      getRegistrations: async () => [
        {
          active: { scriptURL: `https://pages.example.net${WORKER_PATH}` },
          unregister: async () => {
            unregistered.push(WORKER_PATH);
            return true;
          },
        },
      ],
    },
  });
  globals.set("location", { ancestorOrigins: c.ancestorOrigin ? [c.ancestorOrigin] : [] });
  globals.set("document", { referrer: c.referrer });
  globals.set("parent", {
    postMessage(msg: unknown, target: string) {
      parentPosted.push({ msg, target });
    },
  });

  try {
    offlineClear(c.appOrigin, c.localPort);
    await settleMicro(64);
    const posted = parentPosted[0];
    if (!posted) throw new Error("offlineClear did not post erga-cleared to parent");
    const allDeleted =
      deletedCaches.includes(OFFLINE_CACHE) &&
      deletedCaches.includes(DOC_FILES_CACHE) &&
      deletedCaches.includes(LOADER_CACHE) &&
      !dbs.has(KEPT_DB) &&
      dbs.has(SIGNED_OUT) &&
      unregistered.includes(WORKER_PATH);
    observe("outcome", {
      swClearSent: swPosted.some((m) => (m as { type?: string })?.type == "erga-pf-clear"),
      clearedCaches: allDeleted,
      targetOrigin: posted.target,
      clearedType: (posted.msg as { type?: string })?.type ?? "",
    } satisfies ClearOutcome);
  } finally {
    globals.restore();
  }
}

defineOracle<ClearCase, ClearCase, ClearOutcome>({
  id: "client.offline-clear.target-and-wipe",
  owns: ["client/inline/offline-clear.ts"],
  law: {
    id: "client.offline-clear.target-and-wipe.law",
    statement:
      "offlineClear sends erga-pf-clear to any active SW controller (surviving throws), runs clearOffline() to delete caches/KEPT_DB/SW and mark SIGNED_OUT, and posts erga-cleared strictly to appOrigin or validated localhost/127.0.0.1 ancestor/referrer origin (never wildcard).",
    authority: "client/inline/offline-clear.ts",
  },
  arbitrary: Arbitrary.schema(ClearTargetCaseSchema),
  histories: {
    fixedSeeds: [701, 702],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "explicit-app-origin-wins",
        history: {
          appOrigin: "https://app.example.com",
          localPort: ":3000",
          ancestorOrigin: "http://127.0.0.1:4123",
          referrer: "http://localhost/auth/logout",
          hasController: true,
          controllerThrows: false,
        },
      },
      {
        name: "evil-ancestor-falls-back-to-localhost",
        history: {
          appOrigin: "",
          localPort: ":3000",
          ancestorOrigin: "http://localhost.evil.com",
          referrer: "http://127.0.0.1:4567/auth/logout",
          hasController: true,
          controllerThrows: true,
        },
      },
      {
        name: "local-referrer-used-when-no-ancestor",
        history: {
          appOrigin: "",
          localPort: ":3000",
          ancestorOrigin: null,
          referrer: "http://127.0.0.1:4567/auth/logout",
          hasController: false,
          controllerThrows: false,
        },
      },
    ],
  },
  model: specClearCase,
  targets: [
    { name: "real", kind: "real", drive: driveRealOfflineClear },
    { name: "toy", kind: "toy", drive: async (c, obs) => obs("outcome", specClearCase(c)) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "outcome")?.value },
  check: (_c, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "outcome")?.value as ClearOutcome | undefined;
    if (!actual) return violation("client.offline-clear.target-and-wipe.law", "outcome", "missing outcome");
    return differs("client.offline-clear.target-and-wipe.law", "outcome", actual, expected, "offlineClear outcome diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-wildcard-target-origin",
      law: "client.offline-clear.target-and-wipe.law",
      difference: /diverged/,
      history: "explicit-app-origin-wins",
      corrupt: (t) => t.map((o) => (o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as ClearOutcome), targetOrigin: "*" } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/inline/sign-out.ts
// ============================================================================

type SignOutScenario = "sanitizesOriginsAndEnforcesBarrier" | "clearOfflineBarrierTimeoutAndFailure";

async function runSignOutScenario(scenario: SignOutScenario): Promise<string[]> {
  const bad: string[] = [];
  const mountSignOut = (opts: {
    localData?: Record<string, string>;
    sessionData?: Record<string, string>;
    storageThrows?: boolean;
    holdClear?: boolean;
  }) => {
    const clock = makeClock();
    const globals = makeStubGlobals([
      "localStorage",
      "sessionStorage",
      "document",
      "location",
      "addEventListener",
      "caches",
      "indexedDB",
      "IDBOpenDBRequest",
      "navigator",
    ]);
    const ls = makeStorage(opts.localData ?? {}, opts.storageThrows ?? false);
    const ss = makeStorage(opts.sessionData ?? {}, opts.storageThrows ?? false);
    const dbs = new Set<string>([KEPT_DB]);
    const iframes: { tag: string; hidden: boolean; src: string }[] = [];
    const msgListeners: ((e: MessageEvent) => void)[] = [];
    let replacedTo: string | null = null;
    let releaseClear: (() => void) | null = null;
    const clearGate = opts.holdClear
      ? new Promise<void>((r) => {
          releaseClear = r;
        })
      : Promise.resolve();
    const deletedCaches: string[] = [];

    globals.set("localStorage", ls);
    globals.set("sessionStorage", ss);
    globals.set("IDBOpenDBRequest", FakeIdbOpenReq);
    globals.set("indexedDB", makeFakeIdb(dbs));
    globals.set("caches", {
      delete: async (name: string) => {
        await clearGate;
        deletedCaches.push(name);
        return true;
      },
    });
    globals.set("navigator", { serviceWorker: { getRegistrations: async () => [] } });
    globals.set("document", {
      createElement: (tag: string) => ({ tag, hidden: false, src: "" }),
      body: { append: (el: { tag: string; hidden: boolean; src: string }) => iframes.push(el) },
    });
    globals.set("location", {
      replace: (to: string) => {
        replacedTo = to;
      },
    });
    globals.set("addEventListener", (type: string, fn: (e: MessageEvent) => void) => {
      if (type == "message") msgListeners.push(fn);
    });

    return {
      clock,
      ls,
      ss,
      dbs,
      iframes,
      deletedCaches,
      get replacedTo() {
        return replacedTo;
      },
      releaseClear: () => releaseClear?.(),
      fireMessage: (origin: string, data: unknown) => {
        for (const fn of msgListeners) fn({ origin, data } as unknown as MessageEvent);
      },
      restore: () => {
        globals.restore();
        clock.restore();
      },
    };
  };

  if (scenario == "sanitizesOriginsAndEnforcesBarrier") {
    // clearOffline() completes immediately, so ONLY the iframe origin barrier holds back location.replace!
    const env = mountSignOut({
      localData: {
        [KEPT]: '{"docs":[]}',
        "erga:agent-draft:doc1:t1": "half-typed",
        "erga:other": "stay",
        [ORIGINS_KEY]: JSON.stringify([
          "https://a.pages.example",
          "https://a.pages.example",
          "http://127.0.0.1:4000",
          "https://bad.pages.example/with-path",
          "javascript:alert(1)",
          "ftp://files.example",
          42,
        ]),
      },
      sessionData: { "erga:agent-panel": '{"person":"ada"}' },
      holdClear: false,
    });
    try {
      signOut({ to: "/signed-out" });
      await settleMicro(64);
      checkEq(
        bad,
        "immediate-wipe",
        [
          env.ss.getItem("erga:agent-panel"),
          env.ls.getItem("erga:agent-draft:doc1:t1"),
          env.ls.getItem(KEPT),
          env.ls.getItem("erga:other"),
        ],
        [null, null, null, "stay"]
      );
      checkEq(
        bad,
        "hidden-iframes-sanitized",
        env.iframes.map((f) => [f.tag, f.hidden, f.src]),
        [
          ["iframe", true, `https://a.pages.example${CLEAR_PATH}`],
          ["iframe", true, `https://a.pages.example${CLEAR_PATH}`],
          ["iframe", true, `http://127.0.0.1:4000${CLEAR_PATH}`],
        ]
      );
      // Even with clearOffline() DONE, spoofed origin, wrong type, and partial ack must NOT trigger redirect!
      env.fireMessage("https://evil.example", { type: "erga-cleared" });
      env.fireMessage("https://a.pages.example", { type: "wrong" });
      env.fireMessage("https://a.pages.example", null);
      await settleMicro(32);
      checkEq(bad, "waits-after-spoof", env.replacedTo, null);

      env.fireMessage("https://a.pages.example", { type: "erga-cleared" });
      await settleMicro(32);
      checkEq(bad, "waits-for-second-origin", env.replacedTo, null);

      // Duplicate ack from first origin STILL waits for second origin!
      env.fireMessage("https://a.pages.example", { type: "erga-cleared" });
      await settleMicro(32);
      checkEq(bad, "waits-after-duplicate-first-origin", env.replacedTo, null);

      // Second unique origin completes barrier -> removes ORIGINS_KEY and redirects!
      env.fireMessage("http://127.0.0.1:4000", { type: "erga-cleared" });
      await settleMicro(48);
      checkEq(
        bad,
        "navigated-and-removed-origins-key",
        [env.replacedTo, env.ls.getItem(ORIGINS_KEY), env.deletedCaches.includes(OFFLINE_CACHE), env.dbs.has(SIGNED_OUT)],
        ["/signed-out", null, true, true]
      );
    } finally {
      env.restore();
    }
    return bad;
  }

  // clearOfflineBarrierTimeoutAndFailure
  // 1. Even after all origins reply, signOut waits for clearOffline() before navigating!
  const eHold = mountSignOut({
    localData: { [ORIGINS_KEY]: JSON.stringify(["https://one.pages.example"]) },
    holdClear: true,
  });
  try {
    signOut({ to: "/after-clear" });
    await settleMicro(24);
    eHold.fireMessage("https://one.pages.example", { type: "erga-cleared" });
    await settleMicro(32);
    checkEq(bad, "waits-for-clearOffline", eHold.replacedTo, null);
    eHold.releaseClear();
    await settleMicro(64);
    checkEq(bad, "redirects-after-clearOffline", [eHold.replacedTo, eHold.ls.getItem(ORIGINS_KEY)], ["/after-clear", null]);
  } finally {
    eHold.restore();
  }

  // 2. Unresponsive origin frame resolves at 4000ms (not 3999ms) and still completes sign-out!
  const e1 = mountSignOut({ localData: { [ORIGINS_KEY]: JSON.stringify(["https://hung.pages.example"]) } });
  try {
    signOut({ to: "/after-timeout" });
    await e1.clock.advance(3999);
    checkEq(bad, "not-navigated-at-3999ms", e1.replacedTo, null);
    await e1.clock.advance(1);
    await settleMicro(48);
    checkEq(bad, "navigated-at-4000ms", [e1.replacedTo, e1.ls.getItem(ORIGINS_KEY)], ["/after-timeout", null]);
  } finally {
    e1.restore();
  }

  // 3. Empty origins (absent ORIGINS_KEY) navigates immediately without waiting 4000ms.
  const e2 = mountSignOut({ localData: {} });
  try {
    signOut({ to: "/fast" });
    await settleMicro(48);
    checkEq(bad, "empty-origins-fast-redirect", [e2.iframes.length, e2.replacedTo], [0, "/fast"]);
  } finally {
    e2.restore();
  }

  // 4. Corrupted JSON / throwing storage still completes clearOffline and navigates safely.
  const e3 = mountSignOut({ localData: { [ORIGINS_KEY]: "{not-json" } });
  try {
    signOut({ to: "/bad-json" });
    await settleMicro(48);
    checkEq(bad, "bad-json-still-redirects", [e3.iframes.length, e3.replacedTo], [0, "/bad-json"]);
  } finally {
    e3.restore();
  }

  const e4 = mountSignOut({ storageThrows: true });
  try {
    signOut({ to: "/no-storage" });
    await settleMicro(48);
    checkEq(bad, "throwing-storage-still-redirects", e4.replacedTo, "/no-storage");
  } finally {
    e4.restore();
  }
  return bad;
}

defineOracle<{ scenario: SignOutScenario }, { scenario: SignOutScenario }, null>({
  id: "client.sign-out.offline-wipe-and-barrier",
  owns: ["client/inline/sign-out.ts"],
  law: {
    id: "client.sign-out.offline-wipe-and-barrier.law",
    statement:
      "signOut wipes tab panel drawing, half-typed drafts, and quick-search KEPT, strictly filters ORIGINS_KEY to https?://host origins, mounts hidden <iframe> /erga-clear frames, ignores spoofed origins, duplicate acks, and wrong message types, waits for both all unique origins (or 4000 ms timeout) and clearOffline(), removes ORIGINS_KEY, and calls location.replace(to) even on malformed/throwing storage.",
    authority: "client/inline/sign-out.ts",
  },
  histories: {
    fixed: [
      { name: "sanitizes-origins-and-enforces-barrier", history: { scenario: "sanitizesOriginsAndEnforcesBarrier" } },
      { name: "clear-offline-barrier-timeout-and-failure", history: { scenario: "clearOfflineBarrierTimeoutAndFailure" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runSignOutScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length
      ? violation("client.sign-out.offline-wipe-and-barrier.law", "failures", f.join("; "), { actual: f, expected: [] })
      : pass;
  },
  calibrations: [
    {
      name: "catches-spoofed-origin-satisfying-clear",
      law: "client.sign-out.offline-wipe-and-barrier.law",
      difference: /waits-after-spoof/,
      history: "sanitizes-origins-and-enforces-barrier",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["waits-after-spoof: navigated early"] } : o)),
    },
  ],
  determinism: true,
});
