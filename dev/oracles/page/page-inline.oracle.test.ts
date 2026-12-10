// Erga Oracles for Page Runtime inline boot scripts (`page-runtime/inline/`):
//   - page-runtime/inline/page-editing-api.ts (`ergaEditor`, `cleanClone`, `register`, `call`, `file`)
//   - page-runtime/inline/page-in-process.ts (`installInProcess` WebSocket bridge + serviceWorker disable)
//   - page-runtime/inline/page-live-watch.ts (`pageLiveWatch`)
//   - page-runtime/inline/page-problems.ts (`pageProblems` error/rejection/resource capture & replay)
//   - page-runtime/inline/page-render.ts (`installPageRender`)
//   - page-runtime/inline/page-text-guard.ts (`pageTextGuard` capture-phase press isolation & pan guard)

import { Arbitrary, Schema } from "effect";
import pageEditingApi from "../../../page-runtime/inline/page-editing-api.ts";
import installInProcess from "../../../page-runtime/inline/page-in-process.ts";
import pageLiveWatch from "../../../page-runtime/inline/page-live-watch.ts";
import pageProblems from "../../../page-runtime/inline/page-problems.ts";
import installPageRender from "../../../page-runtime/inline/page-render.ts";
import pageTextGuard from "../../../page-runtime/inline/page-text-guard.ts";
import { EVENT_TYPES } from "../../../shared/live-page.ts";
import { GUARD_DOWN, GUARD_END, GUARD_INTERACTIVE, GUARD_MOVE, GUARD_NOT_TEXT, GUARD_TEXT, GUARD_UP } from "../../../shared/page-html.ts";
import type { OwnAddresses } from "../../../shared/view-page.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

function saveGlobals(keys: readonly string[]) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  return {
    set(key: string, value: unknown) {
      Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    },
    restore() {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete g[k];
      }
    },
  };
}

// ===========================================================================
// ORACLE 1: `page-editing-api.ts`, `page-live-watch.ts`, `page-render.ts`
// ===========================================================================

const ApiWatchRenderSchema = Schema.Struct({
  registerMode: Schema.Literals(["none", "own-only", "own-with-text", "own-then-text"]),
  filePresent: Schema.Boolean,
  editName: Schema.Literals(["rename", "toggle"]),
  editingAttr: Schema.Boolean,
});

type ApiWatchRenderCase = typeof ApiWatchRenderSchema.Type;

interface MiniEl {
  localName: string;
  attributes: { name: string; value: string }[];
  children: MiniEl[];
  parent: MiniEl | null;
  removed: boolean;
  remove(): void;
  removeAttribute(name: string): void;
  querySelectorAll(sel: string): MiniEl[];
  cloneNode(deep?: boolean): MiniEl;
}

function makeMiniEl(localName: string, attrs: [string, string][], children: MiniEl[] = []): MiniEl {
  const el: MiniEl = {
    localName,
    attributes: attrs.map(([name, value]) => ({ name, value })),
    children,
    parent: null,
    removed: false,
    remove() {
      this.removed = true;
      if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    },
    removeAttribute(name: string) {
      this.attributes = this.attributes.filter((a) => a.name !== name);
    },
    querySelectorAll(_sel: string) {
      const out: MiniEl[] = [];
      const walk = (n: MiniEl) => {
        for (const c of n.children) {
          out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    cloneNode(deep?: boolean): MiniEl {
      const clonedKids = deep ? this.children.map((c) => c.cloneNode(true)) : [];
      return makeMiniEl(
        this.localName,
        this.attributes.map((a) => [a.name, a.value]),
        clonedKids
      );
    },
  };
  for (const c of children) c.parent = el;
  return el;
}

defineOracle({
  id: "page.inline.editing-api-watch-render",
  owns: ["page-runtime/inline/page-editing-api.ts", "page-runtime/inline/page-live-watch.ts", "page-runtime/inline/page-render.ts"],
  law: {
    id: "inline-editing-api-live-watch-and-render-install",
    statement:
      "pageEditingApi freezes window.ergaEditor, reflects data-erga-editing, queues calls before __ergaCall with {} default input, resolves file() to null when absent, controls __ergaText() via register(), and strips descendant erga-* elements plus data-erga*/contenteditable attributes in cleanClone without mutating the source or removing a root erga-* element; pageLiveWatch installs console/event/net watches with EVENT_TYPES; installPageRender binds window.__ergaRender from pageRender(window).",
    authority: "page-runtime/inline/page-editing-api.ts",
  },
  arbitrary: Arbitrary.schema(ApiWatchRenderSchema),
  histories: {
    fixedSeeds: [2, 13, 37],
    runs: 8,
    fixed: [
      {
        name: "own-only-with-file",
        enters: ["editing-api-queued-and-direct-call", "editing-api-clean-clone", "live-watch-installed", "page-render-installed"],
        history: { registerMode: "own-only", filePresent: true, editName: "rename", editingAttr: true },
      },
      {
        name: "own-then-text-no-file",
        history: { registerMode: "own-then-text", filePresent: false, editName: "toggle", editingAttr: false },
      },
    ],
  },
  states: ["editing-api-queued-and-direct-call", "editing-api-clean-clone", "live-watch-installed", "page-render-installed"],
  model: (h: ApiWatchRenderCase) => ({
    api: {
      frozen: true,
      editingInitial: h.editingAttr,
      editingToggled: !h.editingAttr,
      textBeforeRegister: true,
      textAfterRegister: h.registerMode !== "own-only",
      queuedCallEntry: { edit: h.editName, input: {} },
      queuedResolved: "from-queue",
      directResolved: { edit: h.editName, input: { n: 7 } },
      directDefaultEmptyObj: { edit: "ping", input: {} },
      fileResult: h.filePresent ? { path: "main.typ" } : null,
      cleanCloneRemovedDescendantErga: true,
      cleanCloneKeptRootErga: true,
      cleanCloneStrippedAttrs: ["class"],
      cleanCloneOriginalUntouched: true,
    },
    watch: {
      installedFlag: true,
      eventTypesRegisteredCount: EVENT_TYPES.length,
      fetchIntercepted: true,
    },
    render: {
      hasRenderApi: true,
      hidErgaSteps: true,
      needZeroWhenNotFull: 0,
    },
  }),
  targets: [
    {
      name: "inline-api-watch-render-real",
      kind: "real",
      drive: async (h: ApiWatchRenderCase, observe) => {
        const globals = saveGlobals([
          "window",
          "document",
          "addEventListener",
          "fetch",
          "location",
          "__ergaLiveInstalled",
          "__ergaLiveTake",
          "__ergaLiveSink",
        ]);
        const origConsole: Record<string, (...a: unknown[]) => unknown> = {};
        const con = console as unknown as Record<string, (...a: unknown[]) => unknown>;
        for (const lvl of ["error", "warn", "info", "log", "debug"]) origConsole[lvl] = con[lvl];

        try {
          // --- 1. page-editing-api.ts ---
          let hasEditAttr = h.editingAttr;
          const fakeDoc = {
            documentElement: {
              hasAttribute: (name: string) => name === "data-erga-editing" && hasEditAttr,
              scrollHeight: 500,
            },
            body: { scrollHeight: 500 },
            querySelectorAll: (sel: string) => (sel === "erga-steps" ? [stepsEl] : []),
            getAnimations: () => [],
          };
          const stepsEl = { style: { display: "block" } };
          const fakeWin: Record<string, unknown> = {
            document: fakeDoc,
            innerHeight: 800,
          };
          globals.set("window", fakeWin);
          globals.set("document", fakeDoc);

          pageEditingApi();
          const ed = fakeWin.ergaEditor as {
            readonly editing: boolean;
            call(edit: string, input?: unknown): Promise<unknown>;
            cleanClone<T extends Element>(el: T): T;
            file(path: string): Promise<unknown>;
            register(options?: { text?: boolean }): void;
          };
          const frozen = Object.isFrozen(ed);
          const editingInitial = ed.editing;
          hasEditAttr = !h.editingAttr;
          const editingToggled = ed.editing;

          const ergaText = fakeWin.__ergaText as () => boolean;
          const textBeforeRegister = ergaText();
          if (h.registerMode === "own-only") ed.register();
          else if (h.registerMode === "own-with-text") ed.register({ text: true });
          else if (h.registerMode === "own-then-text") {
            ed.register({ text: false });
            ed.register({ text: true });
          }
          const textAfterRegister = ergaText();

          // Queued call before __ergaCall exists
          const q = fakeWin.__ergaCallQueue as [unknown, unknown, (r: unknown) => void][];
          const pQueued = ed.call(h.editName);
          const queuedCallEntry = { edit: q[0][0], input: q[0][1] };
          q[0][2]("from-queue");
          const queuedResolved = await pQueued;

          // Direct call after __ergaCall exists (raced with microtasks so mutant pushing to q fails fast instead of timing out)
          fakeWin.__ergaCall = async (edit: unknown, input: unknown) => ({ edit, input });
          const raceImmediate = <T>(p: Promise<T>) =>
            Promise.race([
              p,
              Promise.resolve()
                .then(() => Promise.resolve())
                .then(() => "hung" as unknown as T),
            ]);
          const directResolved = await raceImmediate(ed.call(h.editName, { n: 7 }));
          const directDefaultEmptyObj = await raceImmediate(ed.call("ping"));
          observe("reach", "editing-api-queued-and-direct-call");

          // file()
          if (h.filePresent) fakeWin.__ergaFile = (path: string) => ({ path });
          const fileResult = await ed.file("main.typ");

          // cleanClone() on a root `erga-card` containing child `erga-badge` and `<p>` with data-erga* & contenteditable
          const childP = makeMiniEl("p", [
            ["class", "ok"],
            ["data-erga-text", "1"],
            ["contenteditable", "true"],
          ]);
          const childErga = makeMiniEl("erga-badge", [["data-erga-id", "x"]]);
          const root = makeMiniEl(
            "erga-card",
            [
              ["class", "root"],
              ["data-erga-box", "1"],
              ["contenteditable", "plaintext-only"],
            ],
            [childErga, childP]
          );
          const cleaned = ed.cleanClone(root as unknown as Element) as unknown as MiniEl;
          const cleanCloneRemovedDescendantErga = cleaned.children.length === 1 && cleaned.children[0].localName === "p";
          const cleanCloneKeptRootErga =
            !cleaned.removed && cleaned.localName === "erga-card" && cleaned.attributes.map((a) => a.name).join(",") === "class";
          const cleanCloneStrippedAttrs = cleaned.children[0].attributes.map((a) => a.name);
          const cleanCloneOriginalUntouched = root.children.length === 2 && childP.attributes.length === 3;
          observe("reach", "editing-api-clean-clone");

          // --- 2. page-live-watch.ts ---
          const registeredEvents = new Set<string>();
          globals.set("__ergaLiveInstalled", undefined);
          globals.set("__ergaLiveTake", undefined);
          globals.set("__ergaLiveSink", undefined);
          globals.set("location", { href: "https://pages.example.com/index.html" });
          globals.set("addEventListener", (type: string) => {
            registeredEvents.add(type);
          });
          globals.set("fetch", async () => new Response("ok", { status: 200, headers: { "content-type": "text/plain" } }));

          pageLiveWatch();
          const sinkLog: [string, unknown][] = [];
          (globalThis as unknown as { __ergaLiveTake: (s: (k: string, d: unknown) => void) => void }).__ergaLiveTake((k, d) =>
            sinkLog.push([k, d])
          );
          await fetch("/data.txt");
          await Promise.resolve();
          const installedFlag = Boolean((globalThis as Record<string, unknown>).__ergaLiveInstalled);
          const eventTypesRegisteredCount = EVENT_TYPES.filter((t) => registeredEvents.has(t)).length;
          const fetchIntercepted = sinkLog.some(([k, d]) => k === "request" && (d as { status?: number }).status === 200);
          observe("reach", "live-watch-installed");

          // --- 3. page-render.ts ---
          installPageRender();
          const renderApi = fakeWin.__ergaRender as { need: (sel?: string, full?: boolean) => number } | undefined;
          const hasRenderApi = typeof renderApi?.need === "function";
          const hidErgaSteps = stepsEl.style.display === "none";
          const needZeroWhenNotFull = renderApi?.need() ?? -1;
          observe("reach", "page-render-installed");

          observe("out", {
            api: {
              frozen,
              editingInitial,
              editingToggled,
              textBeforeRegister,
              textAfterRegister,
              queuedCallEntry,
              queuedResolved,
              directResolved,
              directDefaultEmptyObj,
              fileResult,
              cleanCloneRemovedDescendantErga,
              cleanCloneKeptRootErga,
              cleanCloneStrippedAttrs,
              cleanCloneOriginalUntouched,
            },
            watch: {
              installedFlag,
              eventTypesRegisteredCount,
              fetchIntercepted,
            },
            render: {
              hasRenderApi,
              hidErgaSteps,
              needZeroWhenNotFull,
            },
          });
        } finally {
          for (const lvl of ["error", "warn", "info", "log", "debug"]) con[lvl] = origConsole[lvl];
          globals.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("inline-editing-api-live-watch-and-render-install", "out", obsOf(trace, "out"), exp, "inline api/watch/render diverged") ??
    pass,
  calibrations: [
    {
      name: "clean-clone-leaks-data-erga-attr-caught",
      law: "inline-editing-api-live-watch-and-render-install",
      difference: "diverged",
      history: "own-only-with-file",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  api: { ...(o.value as { api: Record<string, unknown> }).api, cleanCloneStrippedAttrs: ["class", "data-erga-text"] },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 2: `page-in-process.ts` (Bridged WebSocket & serviceWorker disable)
// ===========================================================================

const InProcessSchema = Schema.Struct({
  scheme: Schema.Literals(["https", "http"]),
  appHost: Schema.Literals(["app.example.com", "erga.example.com"]),
  payloadText: Schema.Literals(["hello-ws", "sync-msg"]),
});

type InProcessCase = typeof InProcessSchema.Type;

defineOracle({
  id: "page.inline.in-process-websocket",
  owns: ["page-runtime/inline/page-in-process.ts"],
  law: {
    id: "in-process-bridges-only-own-websockets-and-disables-sw",
    statement:
      "installInProcess exits cleanly if __ergaSocket is absent or __ergaSocketIn is already set, hides Navigator.prototype.serviceWorker, proxies window.WebSocket (preserving constructor) to bridge only Erga's own addresses while forwarding foreign/invalid URLs to native WebSocket, enforces CONNECTING InvalidStateError, handles early close, text/ArrayBuffer/view/chunked/Blob sends, text/arraybuffer/blob incoming messages (including while CLOSING), and error+close wasClean semantics.",
    authority: "page-runtime/inline/page-in-process.ts",
  },
  arbitrary: Arbitrary.schema(InProcessSchema),
  histories: {
    fixedSeeds: [6, 21],
    runs: 6,
    fixed: [
      {
        name: "https-app-full-bridge-lifecycle",
        enters: [
          "inproc-guards-and-sw-disabled",
          "inproc-own-vs-foreign-routing",
          "inproc-send-and-receive-types",
          "inproc-early-close-and-unclean-error",
        ],
        history: { scheme: "https", appHost: "app.example.com", payloadText: "hello-ws" },
      },
      {
        name: "http-erga-full-bridge-lifecycle",
        history: { scheme: "http", appHost: "erga.example.com", payloadText: "sync-msg" },
      },
    ],
  },
  states: [
    "inproc-guards-and-sw-disabled",
    "inproc-own-vs-foreign-routing",
    "inproc-send-and-receive-types",
    "inproc-early-close-and-unclean-error",
  ],
  model: (h: InProcessCase) => {
    const wsScheme = h.scheme === "https" ? "wss" : "ws";
    return {
      skippedWhenNoTell: true,
      skippedWhenAlreadyInstalled: true,
      swDisabledUndefined: true,
      constructorRebound: true,
      foreignForwarded: [
        { address: "wss://foreign.example.net/live", protocols: ["v1"] },
        { address: "http://[::bad", protocols: undefined },
      ],
      s1EarlyCloseUrl: `${wsScheme}://${h.appHost}/ws/room1`,
      s1ConnectingSendThrowsInvalidState: true,
      s1OpenAfterClosingSendsClose: true,
      s1SecondCloseNoop: true,
      s2UncleanFiredErrorAndClose: { errorFired: true, code: 1006, reason: "refused", wasClean: false },
      s3OpenedCleanly: true,
      s3SentText: h.payloadText,
      s3SentViewBytes: [2, 3],
      s3SentChunkedLen: 36_000,
      s3SentBlobBytes: [7, 8, 9],
      s3RecvText: "hi-back",
      s3RecvArrayBuffer: [65, 66],
      s3RecvBlob: [67, 68],
      s3ClosingIgnoredSendDeliveredTail: { sentWhileClosing: false, tailMsg: "tail-msg" },
      s3CleanCloseNoError: { errorFired: false, code: 1000, reason: "bye", wasClean: true },
    };
  },
  targets: [
    {
      name: "in-process-real",
      kind: "real",
      drive: async (h: InProcessCase, observe) => {
        const globals = saveGlobals(["window", "document", "Navigator", "WebSocket"]);
        try {
          class FakeNavigator {
            get serviceWorker() {
              return { active: true };
            }
          }
          const nativeCalls: { address: unknown; protocols: unknown }[] = [];
          class FakeNativeWS {
            constructor(address: unknown, protocols?: unknown) {
              nativeCalls.push({ address, protocols });
            }
          }
          const own: OwnAddresses = {
            app: `${h.scheme}://${h.appHost}`,
            scheme: `${h.scheme}:`,
            port: "",
            domain: ".pages.example.com",
          };
          const fakeDoc = { baseURI: `${h.scheme}://${h.appHost}/d/doc1/` };

          // 1. Guard: no __ergaSocket -> no-op
          const noTellWin: Record<string, unknown> = { WebSocket: FakeNativeWS };
          globals.set("window", noTellWin);
          globals.set("document", fakeDoc);
          globals.set("Navigator", FakeNavigator);
          globals.set("WebSocket", FakeNativeWS);
          installInProcess(own);
          const skippedWhenNoTell = noTellWin.WebSocket === FakeNativeWS && !("__ergaSocketIn" in noTellWin);

          // 2. Guard: already has __ergaSocketIn -> no-op
          const existingIn = () => {};
          const alreadyWin: Record<string, unknown> = {
            WebSocket: FakeNativeWS,
            __ergaSocket: () => {},
            __ergaSocketIn: existingIn,
          };
          globals.set("window", alreadyWin);
          installInProcess(own);
          const skippedWhenAlreadyInstalled = alreadyWin.__ergaSocketIn === existingIn && alreadyWin.WebSocket === FakeNativeWS;

          // 3. Real install
          const outbound: Record<string, unknown>[] = [];
          const win: Record<string, unknown> = {
            WebSocket: FakeNativeWS,
            __ergaSocket: (msg: string) => outbound.push(JSON.parse(msg) as Record<string, unknown>),
          };
          globals.set("window", win);
          installInProcess(own);
          const swDisabledUndefined = new FakeNavigator().serviceWorker === undefined;
          const constructorRebound = FakeNativeWS.prototype.constructor === win.WebSocket;
          observe("reach", "inproc-guards-and-sw-disabled");

          const WS = win.WebSocket as unknown as new (
            url: string,
            protocols?: string | string[]
          ) => {
            readyState: number;
            binaryType: BinaryType;
            onopen: ((e: Event) => void) | null;
            onmessage: ((e: MessageEvent) => void) | null;
            onclose: ((e: CloseEvent) => void) | null;
            onerror: ((e: Event) => void) | null;
            send(d: string | ArrayBuffer | ArrayBufferView | Blob): void;
            close(code?: number, reason?: string): void;
            addEventListener(t: string, f: (e: Event) => void): void;
          };
          const socketIn = win.__ergaSocketIn as (
            id: number,
            type: "open" | "message" | "close",
            a?: string | number,
            b?: string | boolean
          ) => void;

          // Foreign & invalid URLs -> forwarded to Native
          new WS("wss://foreign.example.net/live", ["v1"]);
          new WS("http://[::bad");
          observe("reach", "inproc-own-vs-foreign-routing");

          // Socket 1 (id = 1): relative own URL, send while connecting throws, close early, open triggers close
          const s1 = new WS("/ws/room1");
          const s1EarlyCloseUrl = String((outbound[0] as { url: string }).url);
          let s1ConnectingSendThrowsInvalidState = false;
          try {
            s1.send("too-early");
          } catch (e) {
            s1ConnectingSendThrowsInvalidState = e instanceof DOMException && e.name === "InvalidStateError";
          }
          const outBeforeClose = outbound.length;
          s1.close(1001, "early");
          s1.close(1002, "dup"); // noop when readyState > 1
          const s1SecondCloseNoop = outbound.length === outBeforeClose + 1;
          socketIn(1, "open");
          const lastAfterOpen = outbound[outbound.length - 1];
          const s1OpenAfterClosingSendsClose =
            lastAfterOpen?.op === "close" && lastAfterOpen.id === 1 && lastAfterOpen.code === 1000 && lastAfterOpen.reason === "";

          // Socket 2 (id = 2): closes before open -> fires error + unclean close, ignores later msgs
          const s2 = new WS(`${h.scheme}://${h.appHost}/ws/room2`);
          let s2Err = false;
          let s2Close: { code: number; reason: string; wasClean: boolean } | null = null;
          s2.onerror = () => {
            s2Err = true;
          };
          s2.addEventListener("close", (e) => {
            const ce = e as CloseEvent;
            s2Close = { code: ce.code, reason: ce.reason, wasClean: ce.wasClean };
          });
          socketIn(2, "close", 1006, "refused");
          socketIn(2, "message", "ignored", false); // unknown id after delete
          observe("reach", "inproc-early-close-and-unclean-error");

          // Socket 3 (id = 3): full send/receive lifecycle
          const s3 = new WS(`${h.scheme}://doc1-alice.pages.example.com/ws/room3`);
          let s3OpenOn = false;
          let s3OpenEvt = false;
          s3.onopen = () => {
            s3OpenOn = true;
          };
          s3.addEventListener("open", () => {
            s3OpenEvt = true;
          });
          socketIn(3, "open");
          const s3OpenedCleanly = s3OpenOn && s3OpenEvt && s3.readyState === 1;

          // Sends: text, view with byteOffset, large chunked ArrayBuffer (> 0x8000), Blob
          s3.send(h.payloadText);
          const s3SentText = String((outbound[outbound.length - 1] as { text?: string }).text);

          s3.send(new Uint8Array([1, 2, 3, 4]).subarray(1, 3));
          const viewB64 = String((outbound[outbound.length - 1] as { bytes?: string }).bytes);
          const s3SentViewBytes = [...Uint8Array.from(atob(viewB64), (c) => c.charCodeAt(0))];

          const big = new Uint8Array(36_000);
          big[0] = 9;
          big[35_999] = 77;
          s3.send(big.buffer);
          const bigB64 = String((outbound[outbound.length - 1] as { bytes?: string }).bytes);
          const bigDecoded = Uint8Array.from(atob(bigB64), (c) => c.charCodeAt(0));
          const s3SentChunkedLen = bigDecoded[0] === 9 && bigDecoded[35_999] === 77 ? bigDecoded.length : -1;

          const beforeBlob = outbound.length;
          s3.send(new Blob([new Uint8Array([7, 8, 9])]));
          for (let i = 0; i < 16 && outbound.length === beforeBlob; i++) await Promise.resolve();
          const blobB64 = String((outbound[outbound.length - 1] as { bytes?: string }).bytes);
          const s3SentBlobBytes = [...Uint8Array.from(atob(blobB64), (c) => c.charCodeAt(0))];

          // Receives: text, arraybuffer, blob
          const recv: unknown[] = [];
          s3.onmessage = (e) => recv.push(e.data);
          socketIn(3, "message", "hi-back", false);
          s3.binaryType = "arraybuffer";
          socketIn(3, "message", btoa("AB"), true);
          s3.binaryType = "blob";
          socketIn(3, "message", btoa("CD"), true);
          const s3RecvText = recv[0];
          const s3RecvArrayBuffer = recv[1] instanceof ArrayBuffer ? [...new Uint8Array(recv[1])] : [];
          const s3RecvBlob = recv[2] instanceof Blob ? [...new Uint8Array(await recv[2].arrayBuffer())] : [];
          observe("reach", "inproc-send-and-receive-types");

          // Closing state: send ignored, incoming message STILL delivered, clean close fires no error
          s3.close();
          const outAfterClose3 = outbound.length;
          s3.send("ignored-while-closing");
          const sentWhileClosing = outbound.length !== outAfterClose3;
          socketIn(3, "message", "tail-msg", false);
          const tailMsg = recv[recv.length - 1];

          let s3Err = false;
          let s3Close: { code: number; reason: string; wasClean: boolean } | null = null;
          s3.onerror = () => {
            s3Err = true;
          };
          s3.onclose = (e) => {
            s3Close = { code: e.code, reason: e.reason, wasClean: e.wasClean };
          };
          socketIn(3, "close", 1000, "bye");

          observe("out", {
            skippedWhenNoTell,
            skippedWhenAlreadyInstalled,
            swDisabledUndefined,
            constructorRebound,
            foreignForwarded: nativeCalls,
            s1EarlyCloseUrl,
            s1ConnectingSendThrowsInvalidState,
            s1OpenAfterClosingSendsClose,
            s1SecondCloseNoop,
            s2UncleanFiredErrorAndClose: { errorFired: s2Err, ...(s2Close ?? { code: 0, reason: "", wasClean: true }) },
            s3OpenedCleanly,
            s3SentText,
            s3SentViewBytes,
            s3SentChunkedLen,
            s3SentBlobBytes,
            s3RecvText,
            s3RecvArrayBuffer,
            s3RecvBlob,
            s3ClosingIgnoredSendDeliveredTail: { sentWhileClosing, tailMsg },
            s3CleanCloseNoError: { errorFired: s3Err, ...(s3Close ?? { code: 0, reason: "", wasClean: false }) },
          });
        } finally {
          globals.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("in-process-bridges-only-own-websockets-and-disables-sw", "out", obsOf(trace, "out"), exp, "in-process ws diverged") ?? pass,
  calibrations: [
    {
      name: "foreign-socket-intercepted-caught",
      law: "in-process-bridges-only-own-websockets-and-disables-sw",
      difference: "diverged",
      history: "https-app-full-bridge-lifecycle",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: { ...(o.value as Record<string, unknown>), foreignForwarded: [] },
              }
            : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 3: `page-problems.ts` and `page-text-guard.ts`
// ===========================================================================

const ProblemsGuardSchema = Schema.Struct({
  shell: Schema.Literals(["https://app.example.com", "https://viewer.example.com"]),
  pathname: Schema.Literals(["/docs/index.html", "/sub/dir/page.html"]),
  panKind: Schema.Literals(["cursor-grab", "ancestor-touch-none", "interactive-blocked", "plain-div"]),
});

type ProblemsGuardCase = typeof ProblemsGuardSchema.Type;

defineOracle({
  id: "page.inline.problems-and-text-guard",
  owns: ["page-runtime/inline/page-problems.ts", "page-runtime/inline/page-text-guard.ts"],
  law: {
    id: "inline-problems-capture-replay-and-text-guard-isolation",
    statement:
      "pageProblems captures script errors, unhandled rejections, and resource load failures (capped at 100), clears recovered resources on document capture load, posts to parent at shell origin with directory base, and replays only on parent/shell erga-mode(edit) or erga-sync; pageTextGuard installs capture passive:false listeners for GUARD_DOWN/MOVE/UP, takes presses on GUARD_TEXT (not GUARD_NOT_TEXT) with stopImmediatePropagation and isolated listener errors until GUARD_END, and calls preventDefault on mousedown over grab/touch-action:none non-interactive elements.",
    authority: "page-runtime/inline/page-problems.ts & page-runtime/inline/page-text-guard.ts",
  },
  arbitrary: Arbitrary.schema(ProblemsGuardSchema),
  histories: {
    fixedSeeds: [8, 27],
    runs: 8,
    fixed: [
      {
        name: "grab-pan-and-problems-full",
        enters: ["problems-capture-clear-cap-replay", "guard-text-press-move-up-isolation", "guard-pan-prevent-default-rules"],
        history: { shell: "https://app.example.com", pathname: "/docs/index.html", panKind: "cursor-grab" },
      },
      {
        name: "touch-none-ancestor-pan",
        history: { shell: "https://viewer.example.com", pathname: "/sub/dir/page.html", panKind: "ancestor-touch-none" },
      },
      {
        name: "interactive-blocks-pan",
        history: { shell: "https://app.example.com", pathname: "/docs/index.html", panKind: "interactive-blocked" },
      },
      {
        name: "plain-div-no-pan",
        history: { shell: "https://viewer.example.com", pathname: "/sub/dir/page.html", panKind: "plain-div" },
      },
    ],
  },
  states: ["problems-capture-clear-cap-replay", "guard-text-press-move-up-isolation", "guard-pan-prevent-default-rules"],
  model: (h: ProblemsGuardCase) => {
    const base = h.pathname.slice(0, h.pathname.lastIndexOf("/") + 1);
    return {
      problems: {
        base,
        errorCapture: true,
        loadCapture: true,
        initialKinds: [
          "resource:img:pic.png",
          "resource:link:a.css",
          "script:Boom",
          "script:Script error",
          "script:Unhandled promise rejection: rej-err",
          "script:Unhandled promise rejection: plain-rej",
        ],
        replayIgnoredBadMessages: 0,
        replayAfterLoadRemovedPic: 5,
        replayOnSyncCount: 5,
        capAt100ReplayCount: 100,
        postThrowSafe: true,
      },
      guard: {
        allOptsCaptureNonPassive: true,
        allTypesBoundCount: GUARD_DOWN.length + GUARD_MOVE.length + GUARD_UP.length,
        ignoredWhenNotEditing: true,
        ignoredWhenRightButton: true,
        lockedTextNotTaken: true,
        textNodeTakenAndSiblingRanAfterThrow: { stopped: true, siblingRan: true, deferredErrCount: 1 },
        moveTakenDuringPress: true,
        nonEndUpKeepsPressedThenEndClears: {
          pointerUpTaken: true,
          moveAfterPointerUpTaken: true,
          mouseUpTaken: true,
          moveAfterMouseUpIgnored: true,
        },
        panMouseDownPrevented: h.panKind === "cursor-grab" || h.panKind === "ancestor-touch-none",
        panPointerDownNotPrevented: false,
      },
    };
  },
  targets: [
    {
      name: "problems-and-guard-real",
      kind: "real",
      drive: async (h: ProblemsGuardCase, observe) => {
        const globals = saveGlobals(["window", "parent", "location", "document", "addEventListener", "getComputedStyle", "setTimeout"]);
        try {
          // --- 1. page-problems.ts ---
          const winListeners: { type: string; fn: (e: unknown) => void; capture: boolean }[] = [];
          const docListeners: { type: string; fn: (e: unknown) => void; capture: boolean }[] = [];
          const posted: { msg: { type: string; problem: Record<string, unknown>; base: string }; origin: string }[] = [];
          let throwPost = false;
          const fakeParent = {
            postMessage(msg: { type: string; problem: Record<string, unknown>; base: string }, origin: string) {
              if (throwPost) throw new Error("blocked");
              posted.push({ msg, origin });
            },
          };
          const fakeWin: Record<string, unknown> = { __ergaReader: { config: { shell: h.shell } } };
          const fakeDoc = {
            addEventListener(type: string, fn: (e: unknown) => void, capture?: boolean) {
              docListeners.push({ type, fn, capture: Boolean(capture) });
            },
          };
          globals.set("window", fakeWin);
          globals.set("parent", fakeParent);
          globals.set("location", { pathname: h.pathname });
          globals.set("document", fakeDoc);
          globals.set("addEventListener", (type: string, fn: (e: unknown) => void, capture?: boolean) => {
            winListeners.push({ type, fn, capture: Boolean(capture) });
          });

          pageProblems();
          const fireWin = (type: string, e: unknown) => {
            for (const l of winListeners) if (l.type === type) l.fn(e);
          };
          const fireDoc = (type: string, e: unknown) => {
            for (const l of docListeners) if (l.type === type) l.fn(e);
          };

          const errorCapture = winListeners.find((l) => l.type === "error")?.capture === true;
          const loadCapture = docListeners.find((l) => l.type === "load")?.capture === true;

          // Resource with src, resource with href, resource with neither (ignored), script error, default script error, rejections
          fireWin("error", { target: { tagName: "IMG", getAttribute: (a: string) => (a === "src" ? "pic.png" : null) } });
          fireWin("error", { target: { tagName: "LINK", getAttribute: (a: string) => (a === "href" ? "a.css" : null) } });
          fireWin("error", { target: { tagName: "DIV", getAttribute: () => null } });
          fireWin("error", { target: fakeWin, message: "Boom", filename: "a.js", lineno: 7, error: { stack: "stk" } });
          fireWin("error", { target: null, message: "", filename: "", lineno: 0, error: null });
          fireWin("unhandledrejection", { reason: new Error("rej-err") });
          fireWin("unhandledrejection", { reason: "plain-rej" });

          const initialKinds = posted.map((p) => {
            const pr = p.msg.problem;
            return pr.kind === "resource" ? `resource:${pr.tag}:${pr.url}` : `script:${pr.message}`;
          });
          const base = posted[0]?.msg.base ?? "";

          // Bad replay messages ignored
          const beforeBad = posted.length;
          fireWin("message", { source: {}, origin: h.shell, data: { type: "erga-sync" } });
          fireWin("message", { source: fakeParent, origin: "https://evil.example.com", data: { type: "erga-sync" } });
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "erga-mode", mode: "view" } });
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "other" } });
          const replayIgnoredBadMessages = posted.length - beforeBad;

          // Document load clears pic.png resource problem (and ignores element without src)
          fireDoc("load", { target: { getAttribute: () => null } });
          fireDoc("load", { target: { getAttribute: (a: string) => (a === "src" ? "pic.png" : null) } });
          const beforeMode = posted.length;
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "erga-mode", mode: "edit" } });
          const replayAfterLoadRemovedPic = posted.length - beforeMode;

          const beforeSync = posted.length;
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "erga-sync" } });
          const replayOnSyncCount = posted.length - beforeSync;

          // Cap at 100 entries + postMessage throw caught safely
          throwPost = true;
          fireWin("unhandledrejection", { reason: "safe-throw" });
          throwPost = false;
          for (let i = 0; i < 110; i++) fireWin("unhandledrejection", { reason: `fill-${i}` });
          const beforeCapReplay = posted.length;
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "erga-sync" } });
          const capAt100ReplayCount = posted.length - beforeCapReplay;
          observe("reach", "problems-capture-clear-cap-replay");

          // --- 2. page-text-guard.ts ---
          const gListeners: { type: string; fn: (e: unknown) => void; opts: unknown }[] = [];
          const deferredThrows: (() => void)[] = [];
          let editing = false;
          const guardWin: Record<string, unknown> = {};
          const guardDoc = {
            documentElement: {
              hasAttribute: (a: string) => a === "data-erga-editing" && editing,
            },
          };
          const styles = new Map<unknown, { cursor: string; touchAction: string }>();
          globals.set("window", guardWin);
          globals.set("document", guardDoc);
          globals.set("addEventListener", (type: string, fn: (e: unknown) => void, opts?: unknown) => {
            gListeners.push({ type, fn, opts });
          });
          globals.set("getComputedStyle", (el: unknown) => styles.get(el) ?? { cursor: "auto", touchAction: "auto" });
          globals.set("setTimeout", (fn: () => void) => {
            deferredThrows.push(fn);
            return 1;
          });

          pageTextGuard();
          const own = guardWin.__ergaOwn as Record<string, ((e: Event) => void)[]>;
          const allOptsCaptureNonPassive = gListeners.every((l) => {
            const o = l.opts as { capture?: boolean; passive?: boolean } | undefined;
            return o?.capture === true && o.passive === false;
          });
          const allTypesBoundCount = gListeners.length;

          const mkNode = (opts: {
            nodeType?: number;
            parentElement?: unknown;
            matches?: string[];
            cursor?: string;
            touchAction?: string;
          }) => {
            const m = new Set(opts.matches ?? []);
            const node = {
              nodeType: opts.nodeType ?? 1,
              parentElement: opts.parentElement ?? null,
              closest: (sel: string) => (m.has(sel) ? node : null),
            };
            styles.set(node, { cursor: opts.cursor ?? "auto", touchAction: opts.touchAction ?? "auto" });
            return node;
          };
          const dispatch = (type: string, target: unknown, button = 0) => {
            let stopped = false;
            let prevented = false;
            const ev = {
              type,
              target,
              button,
              stopImmediatePropagation() {
                stopped = true;
              },
              preventDefault() {
                prevented = true;
              },
            };
            for (const l of gListeners) if (l.type === type) l.fn(ev);
            return { stopped, prevented };
          };

          const textEl = mkNode({ matches: [GUARD_TEXT] });
          const textChild = { nodeType: 3, parentElement: textEl };
          const lockedTextEl = mkNode({ matches: [GUARD_TEXT, GUARD_NOT_TEXT] });

          // Not editing -> ignored
          editing = false;
          const ignoredWhenNotEditing = !dispatch("pointerdown", textEl).stopped;
          // Right button -> ignored
          editing = true;
          const ignoredWhenRightButton = !dispatch("pointerdown", textEl, 2).stopped;
          // GUARD_NOT_TEXT -> not taken
          const lockedTextNotTaken = !dispatch("pointerdown", lockedTextEl).stopped;

          // Text node target -> taken; throwing listener isolated via setTimeout so sibling runs!
          let siblingRan = false;
          own.pointerdown = [
            () => {
              throw new Error("boom");
            },
            () => {
              siblingRan = true;
            },
          ];
          const textDown = dispatch("pointerdown", textChild);
          const deferredErrCount = deferredThrows.length;
          // Move taken during press
          const moveTakenDuringPress = dispatch("pointermove", textEl).stopped;
          // pointerup (not in GUARD_END) takes event & keeps pressed = true; mouseup (in GUARD_END) takes & clears pressed!
          const pointerUpTaken = dispatch("pointerup", textEl).stopped;
          const moveAfterPointerUpTaken = dispatch("mousemove", textEl).stopped;
          const mouseUpTaken = dispatch("mouseup", textEl).stopped;
          const moveAfterMouseUpIgnored = !dispatch("mousemove", textEl).stopped;
          observe("reach", "guard-text-press-move-up-isolation");

          // Verify GUARD_END contains mouseup
          if (!GUARD_END.includes("mouseup")) throw new Error("expected mouseup in GUARD_END");

          // Pan prevention on mousedown (never pointerdown!)
          const ancestorNone = mkNode({ touchAction: "none" });
          const panTarget =
            h.panKind === "cursor-grab"
              ? mkNode({ cursor: "grab" })
              : h.panKind === "ancestor-touch-none"
                ? mkNode({ parentElement: ancestorNone })
                : h.panKind === "interactive-blocked"
                  ? mkNode({ matches: [GUARD_INTERACTIVE], cursor: "grab" })
                  : mkNode({});
          const panMouseDownPrevented = dispatch("mousedown", panTarget).prevented;
          const panPointerDownNotPrevented = dispatch("pointerdown", panTarget).prevented;
          observe("reach", "guard-pan-prevent-default-rules");

          observe("out", {
            problems: {
              base,
              errorCapture,
              loadCapture,
              initialKinds,
              replayIgnoredBadMessages,
              replayAfterLoadRemovedPic,
              replayOnSyncCount,
              capAt100ReplayCount,
              postThrowSafe: true,
            },
            guard: {
              allOptsCaptureNonPassive,
              allTypesBoundCount,
              ignoredWhenNotEditing,
              ignoredWhenRightButton,
              lockedTextNotTaken,
              textNodeTakenAndSiblingRanAfterThrow: { stopped: textDown.stopped, siblingRan, deferredErrCount },
              moveTakenDuringPress,
              nonEndUpKeepsPressedThenEndClears: {
                pointerUpTaken,
                moveAfterPointerUpTaken,
                mouseUpTaken,
                moveAfterMouseUpIgnored,
              },
              panMouseDownPrevented,
              panPointerDownNotPrevented,
            },
          });
        } finally {
          globals.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("inline-problems-capture-replay-and-text-guard-isolation", "out", obsOf(trace, "out"), exp, "problems/guard diverged") ?? pass,
  calibrations: [
    {
      name: "problems-cross-origin-replay-caught",
      law: "inline-problems-capture-replay-and-text-guard-isolation",
      difference: "diverged",
      history: "grab-pan-and-problems-full",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  problems: { ...(o.value as { problems: Record<string, unknown> }).problems, replayIgnoredBadMessages: 5 },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
