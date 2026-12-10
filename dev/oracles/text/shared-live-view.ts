// Oracles for view_page / eval_in_page limits and live-page logs/queries/formatters/watch:
//   - shared/view-page.ts
//   - shared/live-page.ts

import { Arbitrary, Schema } from "effect";
import {
  actsOnPage,
  clock,
  CONSOLE_LEVELS,
  CONSOLE_TEXT_MAX,
  ConsoleLog,
  describeAct,
  describeConsole,
  describeConsumer,
  describeEvents,
  describeNetwork,
  describeTab,
  EVENT_TYPES,
  fromTiming,
  liveWait,
  liveWatch,
  matcher,
  mergeHooked,
  parseSince,
  queryConsole,
  queryEvents,
  queryNetwork,
  Ring,
  shownInTab,
  type ConsoleEntry,
  type Consumer,
  type EventEntry,
  type HookedRequest,
  type LiveRequest,
} from "../../../shared/live-page.ts";
import {
  EVAL_MAX_JSON,
  EVAL_TIMEOUT,
  evalTimeout,
  FRAMES,
  isOwn,
  renderTimes,
  VIEW_DEFAULT,
  type OwnAddresses,
} from "../../../shared/view-page.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 1: View-Page Limits, Render Times & Own-Origin Predicate (`shared/view-page.ts`)
// ============================================================================

const ViewCaseSchema = Schema.Struct({
  hasFrames: Schema.Boolean,
  hasAtMs: Schema.Boolean,
  hasSteps: Schema.Boolean,
  hasEval: Schema.Boolean,
  timeout: Schema.Literals([0, 50, 500, 20_000]),
  urlKind: Schema.Literals(["app", "pages-match", "pages-wrong-port", "pages-wrong-scheme", "external"]),
});
type ViewCase = typeof ViewCaseSchema.Type;

const TEST_OWN: OwnAddresses = {
  app: "https://app.example.com:8443",
  scheme: "https:",
  port: "8443",
  domain: ".pages.example.com",
};

function urlForKind(kind: ViewCase["urlKind"]): string {
  if (kind === "app") return "https://app.example.com:8443/docs";
  if (kind === "pages-match") return "https://d1.pages.example.com:8443/index.html";
  if (kind === "pages-wrong-port") return "https://d1.pages.example.com:9443/index.html";
  if (kind === "pages-wrong-scheme") return "http://d1.pages.example.com:8443/index.html";
  return "https://other.example.com:8443/x";
}

defineOracle({
  id: "shared.view-page-limits",
  owns: ["shared/view-page.ts"],
  law: {
    id: "SHARED.VIEW_PAGE_TIMES_TIMEOUT_AND_OWN",
    statement:
      "renderTimes prioritizes frames > atMs > afterStep (1000) > eval (0) > afterLoad (600); evalTimeout clamps to [100, 15000] defaulting to 5000; isOwn accepts only the app origin or pages-domain URLs matching scheme and port.",
    authority: "shared/view-page.ts",
  },
  arbitrary: Arbitrary.schema(ViewCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 25,
    fixed: [
      {
        name: "frames-app-origin",
        enters: ["own-true"],
        history: { hasFrames: true, hasAtMs: false, hasSteps: false, hasEval: false, timeout: 0, urlKind: "app" },
      },
      {
        name: "eval-external-origin",
        enters: ["own-false"],
        history: { hasFrames: false, hasAtMs: false, hasSteps: false, hasEval: true, timeout: 50, urlKind: "external" },
      },
      {
        name: "pages-match-steps",
        enters: ["own-true"],
        history: { hasFrames: false, hasAtMs: false, hasSteps: true, hasEval: false, timeout: 20_000, urlKind: "pages-match" },
      },
      {
        name: "default-after-load",
        enters: ["own-true"],
        history: { hasFrames: false, hasAtMs: false, hasSteps: false, hasEval: false, timeout: 0, urlKind: "app" },
      },
    ],
  },
  states: ["own-true", "own-false"],
  reached(c: ViewCase) {
    return new Set([c.urlKind === "app" || c.urlKind === "pages-match" ? "own-true" : "own-false"]);
  },
  model(c: ViewCase) {
    const times = c.hasFrames ? [100, 500] : [c.hasAtMs ? 250 : c.hasSteps ? 1000 : c.hasEval ? 0 : 600];
    const t = Math.max(100, Math.min(15_000, c.timeout || 5000));
    return {
      consts: {
        viewDefault: { width: 1280, height: 800 },
        frames: { afterStep: 1000, afterLoad: 600, max: 10_000, count: 6 },
        evalTimeout: { default: 5000, max: 15_000 },
        evalMaxJson: 20_000,
      },
      times,
      timeout: t,
      own: c.urlKind === "app" || c.urlKind === "pages-match",
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: ViewCase, observe) {
        const req = {
          ...(c.hasFrames ? { frames: [100, 500] } : {}),
          ...(c.hasAtMs ? { atMs: 250 } : {}),
          ...(c.hasSteps ? { steps: ["1"] } : {}),
          ...(c.hasEval ? { evaluate: "1+1" } : {}),
          ...(c.timeout ? { timeout: c.timeout } : {}),
        };
        observe("view", {
          consts: {
            viewDefault: VIEW_DEFAULT,
            frames: FRAMES,
            evalTimeout: EVAL_TIMEOUT,
            evalMaxJson: EVAL_MAX_JSON,
          },
          times: renderTimes(req),
          timeout: evalTimeout(req),
          own: isOwn(TEST_OWN, new URL(urlForKind(c.urlKind))),
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.VIEW_PAGE_TIMES_TIMEOUT_AND_OWN", "view", obsOf(trace, "view"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-wrong-port-pages-own",
      law: "SHARED.VIEW_PAGE_TIMES_TIMEOUT_AND_OWN",
      history: "eval-external-origin",
      corrupt(trace) {
        return trace.map((o) => (o.checkpoint === "view" ? { ...o, value: { ...(o.value as Record<string, unknown>), own: true } } : o));
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Live Page Logs, Queries, Formatters & Watch Script (`shared/live-page.ts`)
// ============================================================================

const ReqKindSchema = Schema.Struct({
  kind: Schema.Literals(["console", "network", "events", "inspect", "click", "key"]),
  timeout: Schema.Literals([0, 2000]),
});
type ReqKind = typeof ReqKindSchema.Type;

function makeLiveReq(c: ReqKind): LiveRequest {
  if (c.kind === "inspect") return { kind: "inspect", ...(c.timeout ? { timeout: c.timeout } : {}) };
  if (c.kind === "key") return { kind: "key", key: "Enter" };
  return { kind: c.kind } as LiveRequest;
}

defineOracle({
  id: "shared.live-page-logs-and-watch",
  owns: ["shared/live-page.ts"],
  law: {
    id: "SHARED.LIVE_PAGE_LOGS_QUERIES_FORMATTERS_AND_WATCH",
    statement:
      "ConsoleLog/Ring bound capacity with dedup and drop counts; query{Console,Network,Events}, fromTiming, mergeHooked, parseSince, describe*, and liveWatch accurately collect, filter, merge, and describe console, network, event, and interaction records.",
    authority: "shared/live-page.ts",
  },
  arbitrary: Arbitrary.schema(ReqKindSchema),
  histories: {
    fixedSeeds: [0],
    runs: 12,
    fixed: [
      { name: "inspect-req", enters: ["acts-no", "shown-yes"], history: { kind: "inspect", timeout: 2000 } },
      { name: "click-req", enters: ["acts-yes", "shown-yes"], history: { kind: "click", timeout: 0 } },
      { name: "console-req", enters: ["acts-no", "shown-no"], history: { kind: "console", timeout: 0 } },
    ],
  },
  states: ["acts-yes", "acts-no", "shown-yes", "shown-no"],
  reached(c: ReqKind) {
    const r = new Set<string>();
    const acts = c.kind === "click" || c.kind === "key";
    r.add(acts ? "acts-yes" : "acts-no");
    r.add(acts || c.kind === "inspect" ? "shown-yes" : "shown-no");
    return r;
  },
  model(c: ReqKind) {
    const acts = c.kind === "click" || c.kind === "key";
    const shown = acts || c.kind === "inspect";
    const wait = 12_000 + (c.kind === "inspect" ? evalTimeout(c.timeout ? { timeout: c.timeout } : {}) : 0);
    return {
      reqPreds: { acts, shown, wait },
      core: {
        levelsOk: true,
        eventTypesCount: 11,
        consoleDedupAndEvict: {
          total: 4,
          dropped: 2,
          remainingKeys: ["warn:m2", "log:m3"],
          truncatedLen: CONSOLE_TEXT_MAX + 1,
        },
        matcherRegex: true,
        matcherBadRegexFallback: true,
        matcherEmpty: true,
        queryConsoleOut: { matched: 2, returned: 1, lastText: "err two" },
        ringDropped: 1,
        ringAll: ["b", "c"],
        timings: {
          ergaVia: "erga",
          ergaContentRange: "bytes 0-99/200",
          ergaTypeFromTiming: "audio/mpeg",
          swVia: "service worker",
          cacheVia: "cache",
          netVia: "network",
        },
        mergedCount: 2,
        mergedMatchedMethod: "POST",
        mergedMatchedRange: "bytes=0-10",
        mergedUnmatchedViaXhr: "xmlhttprequest",
        queryNetFailed: 2,
        queryEventsOut: 1,
        sinceNull: null,
        sinceNum: 1234,
        sinceNanNull: null,
        sinceAgoSec: 1_700_000_000_000 - 30_000,
        sinceAgoMin: 1_700_000_000_000 - 300_000,
        sinceAgoHr: 1_700_000_000_000 - 7_200_000,
        sinceEpochStr: 1_700_000_000_123,
        sinceIso: Date.UTC(2026, 0, 1, 12, 30, 0),
        sinceBadThrows: true,
        clockOut: "12:30:05.007",
      },
      descriptions: {
        conEmptyZero: "The console is empty: nothing logged since the page loaded in this tab.",
        conEmptyNonZero: "No console messages match (the tab has logged 3 messages).",
        conFullHasCountAndDrop: true,
        netEmptyNote: "No requests match.\nNote A",
        netFullHasMbKbB: true,
        consumerText: "the page called preventDefault (its listener on <button#go>, target phase, /app.js:10)",
        eventsEmpty: "No pointer or key events on the page yet.",
        eventsFullOk: true,
        actClickOk: true,
        actKeyOk: true,
        tabFocused: "(From index.html in the user's focused tab.)",
        tabVisible: "(From index.html in the user's visible tab.)",
        tabBg: "(From index.html in the user's background tab.)",
        tabNone: "",
      },
      watch: {
        idempotent: true,
        consoleStyledStripped: "styled hello 1",
        consoleElAndCycle: true,
        mediaErrorLogged: true,
        uncaughtLogged: true,
        rejectionLogged: true,
        fetchSuccessLogged: true,
        fetchRejectLogged: true,
        xhrSuccessLogged: true,
        xhrFailLogged: true,
        eventAndConsumeLogged: true,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c: ReqKind, observe) {
        const req = makeLiveReq(c);
        const clog = new ConsoleLog(2);
        clog.add("error", "m1", "page", 100);
        clog.add("error", "m1", "page", 200); // dedup count=2
        clog.add("warn", "m2", "page", 300);
        clog.add("log", "m3", "page", 400); // evicts m1 (count 2 -> dropped=2)
        const truncLog = new ConsoleLog(5);
        truncLog.add("log", "x".repeat(CONSOLE_TEXT_MAX + 50), "page", 1);

        const qEntries: ConsoleEntry[] = [
          { level: "log", text: "ignored", source: "page", count: 1, first: 100, last: 100 },
          { level: "error", text: "err one", source: "page", count: 1, first: 200, last: 200 },
          { level: "error", text: "err two", source: "page", count: 1, first: 300, last: 300 },
        ];
        const qCon = queryConsole(qEntries, { levels: ["error"], pattern: "err", since: 150, limit: 1 });

        const ring = new Ring<string>(2);
        ring.push("a");
        ring.push("b");
        ring.push("c");

        const base = "https://pages.example.com/_d/tok/";
        const tErga = fromTiming(
          {
            name: `${base}song.mp3`,
            initiatorType: "audio",
            startTime: 10,
            duration: 50,
            responseStatus: 206,
            transferSize: 100,
            decodedBodySize: 100,
            serverTiming: [{ name: "file", description: "r2 bytes 0-99/200 type audio/mpeg" }],
          },
          1000,
          base,
          "page"
        );
        const tSw = fromTiming({ name: "https://cdn.example.com/a.js", startTime: 20, duration: 5, workerStart: 12 }, 1000, base, "page");
        const tCache = fromTiming(
          { name: "https://cdn.example.com/b.css", startTime: 30, duration: 1, transferSize: 0, decodedBodySize: 500 },
          1000,
          base,
          "page"
        );
        const tNet = fromTiming(
          { name: "https://api.example.com/data", startTime: 40, duration: 15, responseStatus: 500, contentType: "application/json" },
          1000,
          base,
          "page"
        );

        const hooked: HookedRequest[] = [
          {
            url: "https://api.example.com/data",
            method: "POST",
            range: "bytes=0-10",
            status: 500,
            type: "application/json",
            contentRange: "bytes 0-10/100",
            at: 1045,
            via: "fetch",
          },
          {
            url: "https://api.example.com/xhr-only",
            method: "GET",
            error: "network error",
            at: 5000,
            via: "xhr",
          },
        ];
        const merged = mergeHooked([tNet], hooked);
        const qNet = queryNetwork(merged, { failed: true });
        const evList: EventEntry[] = [
          { at: 100, type: "click", target: "<button>", trusted: true, defaultPrevented: false, consumed: [], frame: "page" },
          { at: 300, type: "keydown", target: "<input>", trusted: false, agent: true, defaultPrevented: true, consumed: [], frame: "sub" },
        ];
        const qEv = queryEvents(evList, { since: 200, limit: 10 });

        const now = 1_700_000_000_000;
        let sinceBadThrows = false;
        try {
          parseSince("not-a-time", now);
        } catch {
          sinceBadThrows = true;
        }

        // Descriptions
        const cons: Consumer = { how: "preventDefault", by: "page", on: "<button#go>", phase: "target", where: "/app.js:10" };
        const dConFull = describeConsole({
          entries: [{ level: "error", text: "boom", source: "page", count: 3, first: 1000, last: 2000 }],
          matched: 2,
          total: 5,
          dropped: 1,
        });
        const dNetFull = describeNetwork({
          entries: [
            { ...tErga, size: 2 * 1024 * 1024, range: "bytes=0-99" },
            { url: "https://x.example.com/k", at: 1000, duration: 5, via: "network", frame: "sub", size: 2048 },
            { url: "https://x.example.com/b", at: 1000, duration: 5, via: "network", frame: "page", size: 512, error: "aborted" },
          ],
          matched: 4,
          dropped: 1,
          note: "extra",
        });
        const dEvFull = describeEvents({
          entries: [
            {
              at: 1000,
              type: "click",
              target: "<button>",
              trusted: false,
              agent: true,
              defaultPrevented: true,
              consumed: [],
              frame: "sub",
            },
            { at: 2000, type: "keydown", target: "document", trusted: true, defaultPrevented: true, consumed: [cons], frame: "page" },
          ],
          matched: 3,
        });
        const dActClick = describeAct("click", {
          target: "<button>",
          covered: "<div.modal>",
          at: { x: 10.4, y: 20.6 },
          events: ["pointerdown", "click"],
          trusted: false,
          activation: { before: { isActive: false, hasBeenActive: false }, after: { isActive: false, hasBeenActive: false } },
          consumed: [cons],
          defaultPrevented: true,
          media: [{ element: "<video>" }],
          console: [{ level: "error", text: "fail", source: "page", count: 2, first: 1, last: 2 }],
        });
        const dActKey = describeAct("key", {
          target: "<input>",
          events: ["keydown", "keyup"],
          trusted: false,
          activation: { before: { isActive: false, hasBeenActive: true }, after: { isActive: false, hasBeenActive: true } },
          consumed: [],
          defaultPrevented: false,
        });

        // Direct liveWatch execution on a saved/restored globalThis slice (so gaps.ts module closures work natively!).
        const g = globalThis as Record<string, unknown>;
        const keys = [
          "__ergaLiveInstalled",
          "__ergaLiveSink",
          "__ergaLiveTake",
          "console",
          "addEventListener",
          "location",
          "performance",
          "fetch",
          "XMLHttpRequest",
          "Event",
        ];
        const saved = new Map<string, PropertyDescriptor | undefined>();
        for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(g, k));

        const listeners: Record<string, Array<(e: unknown) => void>> = {};
        class FakeEvent {
          type: string;
          eventPhase = 2;
          currentTarget = { localName: "button", id: "go", nodeType: 1 };
          constructor(type: string) {
            this.type = type;
          }
          preventDefault() {}
          stopPropagation() {}
          stopImmediatePropagation() {}
        }
        class FakeXHR {
          status = 200;
          private cbs: Array<() => void> = [];
          open(_m: string, _u: string) {}
          setRequestHeader(_n: string, _v: string) {}
          addEventListener(ev: string, fn: () => void) {
            if (ev === "loadend") this.cbs.push(fn);
          }
          getResponseHeader(k: string) {
            return k === "content-type" ? "text/plain" : k === "content-range" ? "bytes 0-1/2" : null;
          }
          send() {
            for (const fn of this.cbs) fn();
          }
        }
        let fetchMode: "ok" | "fail" = "ok";
        let idempotent = false;
        const taken: Array<[string, unknown]> = [];
        try {
          delete g.__ergaLiveInstalled;
          delete g.__ergaLiveSink;
          delete g.__ergaLiveTake;
          g.console = { error() {}, warn() {}, info() {}, log() {}, debug() {} };
          g.location = { href: "https://pages.example.com/_d/tok/index.html" };
          g.performance = { setResourceTimingBufferSize() {} };
          g.Event = FakeEvent;
          g.XMLHttpRequest = FakeXHR;
          g.addEventListener = (type: string, fn: (e: unknown) => void) => {
            (listeners[type] ??= []).push(fn);
          };
          g.fetch = async () => {
            if (fetchMode === "fail") throw new Error("offline");
            return new Response("hi", {
              status: 206,
              headers: { "content-type": "text/plain", "content-range": "bytes 0-1/2", "content-length": "2" },
            });
          };

          liveWatch({ events: true, net: true, types: ["click"] });
          const origLogFn = (g.console as Record<string, unknown>).log;
          liveWatch({ events: true, net: true, types: ["click"] }); // idempotent!
          idempotent = (g.console as Record<string, unknown>).log === origLogFn;

          // Buffer before take
          (g.console as { log: (...a: unknown[]) => void }).log("%cstyled%c hello", "color:red", "font-weight:bold", 1);
          const cyc: Record<string, unknown> = {};
          cyc.self = cyc;
          (g.console as { warn: (...a: unknown[]) => void }).warn({ nodeType: 1, localName: "div", id: "box" }, cyc, {
            big: "z".repeat(600),
          });

          (g.__ergaLiveTake as (sink: (k: string, d: unknown) => void) => void)((k, d) => {
            taken.push([k, d]);
          });

          // Trigger error events (media element + uncaught script) and unhandledrejection
          for (const fn of listeners.error ?? []) {
            fn({
              target: {
                nodeType: 1,
                localName: "video",
                id: "v1",
                currentSrc: "clip.mp4",
                getAttribute: () => null,
                error: { code: 4, message: "codec" },
              },
            });
            fn({ target: g, error: new TypeError("oops"), message: "oops", filename: "app.js", lineno: 7 });
          }
          for (const fn of listeners.unhandledrejection ?? []) fn({ reason: new Error("rej") });

          // Trigger hooked fetch ok + reject
          await (g.fetch as (u: string, i?: RequestInit) => Promise<Response>)("data.json", {
            method: "POST",
            headers: { Range: "bytes=0-1" },
          });
          fetchMode = "fail";
          await (g.fetch as (u: string) => Promise<Response>)("fail.json").catch(() => {});
          await Promise.resolve();

          // Trigger hooked XHR ok + fail (status=0)
          const x1 = new FakeXHR();
          x1.open("GET", "x.txt");
          x1.setRequestHeader("Range", "bytes=0-1");
          x1.send();
          const x2 = new FakeXHR();
          x2.status = 0;
          x2.open("GET", "bad.txt");
          x2.send();

          // Trigger watched click + consume
          const clickEv = new FakeEvent("click");
          for (const fn of listeners.click ?? []) fn(clickEv);
          clickEv.preventDefault();
        } finally {
          for (const [k, desc] of saved) {
            if (desc) Object.defineProperty(g, k, desc);
            else delete g[k];
          }
        }

        const conMsgs = taken.filter(([k]) => k === "console").map(([, d]) => (d as { text: string }).text);
        const reqMsgs = taken.filter(([k]) => k === "request").map(([, d]) => d as HookedRequest);

        observe("live", {
          reqPreds: { acts: actsOnPage(req), shown: shownInTab(req), wait: liveWait(req) },
          core: {
            levelsOk: CONSOLE_LEVELS.join(",") === "error,warn,info,log,debug",
            eventTypesCount: EVENT_TYPES.length,
            consoleDedupAndEvict: {
              total: clog.total,
              dropped: clog.dropped,
              remainingKeys: clog.entries().map((e) => `${e.level}:${e.text}`),
              truncatedLen: truncLog.entries()[0].text.length,
            },
            matcherRegex: matcher("foo.*bar")("FOO123bar") && !matcher("foo.*bar")("baz"),
            matcherBadRegexFallback: matcher("[unclosed")("has [UNCLOSED here"),
            matcherEmpty: matcher(undefined)("anything"),
            queryConsoleOut: { matched: qCon.matched, returned: qCon.entries.length, lastText: qCon.entries[0]?.text ?? "" },
            ringDropped: ring.dropped,
            ringAll: ring.all(),
            timings: {
              ergaVia: tErga.via,
              ergaContentRange: tErga.contentRange ?? "",
              ergaTypeFromTiming: tErga.type ?? "",
              swVia: tSw.via,
              cacheVia: tCache.via,
              netVia: tNet.via,
            },
            mergedCount: merged.length,
            mergedMatchedMethod: merged[0].method ?? "",
            mergedMatchedRange: merged[0].range ?? "",
            mergedUnmatchedViaXhr: merged[1].initiator ?? "",
            queryNetFailed: qNet.matched,
            queryEventsOut: qEv.matched,
            sinceNull: parseSince("", now),
            sinceNum: parseSince(1234, now),
            sinceNanNull: parseSince(Number.NaN, now),
            sinceAgoSec: parseSince("30s ago", now),
            sinceAgoMin: parseSince("5m", now),
            sinceAgoHr: parseSince("2h", now),
            sinceEpochStr: parseSince("1700000000123", now),
            sinceIso: parseSince("2026-01-01T12:30:00Z", now),
            sinceBadThrows,
            clockOut: clock(Date.UTC(2026, 0, 1, 12, 30, 5, 7)),
          },
          descriptions: {
            conEmptyZero: describeConsole({ entries: [], matched: 0, total: 0, dropped: 0 }),
            conEmptyNonZero: describeConsole({ entries: [], matched: 0, total: 3, dropped: 0 }),
            conFullHasCountAndDrop:
              dConFull.includes("[×3,") && dConFull.includes("the last 1 shown") && dConFull.includes("1 older ones dropped"),
            netEmptyNote: describeNetwork({ entries: [], matched: 0, dropped: 0, note: "Note A" }),
            netFullHasMbKbB:
              dNetFull.includes("2.0 MB") &&
              dNetFull.includes("2 KB") &&
              dNetFull.includes("512 B") &&
              dNetFull.includes("failed: aborted") &&
              dNetFull.includes("1 older dropped"),
            consumerText: describeConsumer(cons),
            eventsEmpty: describeEvents({ entries: [], matched: 0 }),
            eventsFullOk:
              dEvFull.includes("sent by the agent") &&
              dEvFull.includes("(default prevented)") &&
              dEvFull.includes("the page called preventDefault"),
            actClickOk:
              dActClick.includes("Clicked <button> at (10, 21)") &&
              dActClick.includes("<div.modal> on top") &&
              dActClick.includes("The page's media after:") &&
              dActClick.includes("[×2]"),
            actKeyOk: dActKey.includes("Pressed a key on <input>") && dActKey.includes("Nobody called preventDefault"),
            tabFocused: describeTab({ page: "index.html", visible: true, focused: true }),
            tabVisible: describeTab({ page: "index.html", visible: true, focused: false }),
            tabBg: describeTab({ page: "index.html", visible: false, focused: false }),
            tabNone: describeTab(undefined),
          },
          watch: {
            idempotent,
            consoleStyledStripped: conMsgs[0] ?? "",
            consoleElAndCycle: (conMsgs[1] ?? "").includes("<div#box>") && (conMsgs[1] ?? "").includes("…"),
            mediaErrorLogged: conMsgs.some((m) => m.includes("<video#v1> failed to load clip.mp4 (MEDIA_ERR_SRC_NOT_SUPPORTED: codec)")),
            uncaughtLogged: conMsgs.some((m) => m.includes("Uncaught TypeError: oops (app.js:7)")),
            rejectionLogged: conMsgs.some((m) => m.includes("Unhandled rejection: Error: rej")),
            fetchSuccessLogged: reqMsgs.some((r) => r.via === "fetch" && r.status === 206 && r.range === "bytes=0-1"),
            fetchRejectLogged: reqMsgs.some((r) => r.via === "fetch" && (r.error ?? "").includes("offline")),
            xhrSuccessLogged: reqMsgs.some((r) => r.via === "xhr" && r.status === 200 && r.range === "bytes=0-1"),
            xhrFailLogged: reqMsgs.some((r) => r.via === "xhr" && (r.error ?? "").includes("network error")),
            eventAndConsumeLogged: taken.some(([k]) => k === "event") && taken.some(([k]) => k === "consume"),
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.LIVE_PAGE_LOGS_QUERIES_FORMATTERS_AND_WATCH", "live", obsOf(trace, "live"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-broken-console-eviction",
      law: "SHARED.LIVE_PAGE_LOGS_QUERIES_FORMATTERS_AND_WATCH",
      history: "inspect-req",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "live"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  core: {
                    ...((o.value as Record<string, unknown>).core as Record<string, unknown>),
                    ringDropped: 0,
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
