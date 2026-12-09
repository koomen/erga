// Oracles for three previously unowned high-risk client/shell/ files at the untrusted-iframe <-> shell boundary:
//   1. `client.shell.page-frame-boundary`: client/shell/page-frame.ts origin/source filtering, non-edit guard,
//      about:blank post() safety, MessageChannel port lifecycle + cleanup, erga-nav/erga-hello trap, PAGE_KEY alert
//      isolation, reload-loop breaker, pointer scaling, mod-key tracking, load() encoding, and dispose().
//   2. `client.shell.page-tools-rpc`: client/shell/page-tools.ts origin/source/type/id validation, timeout fallback,
//      non-object result rejection, and dispose() cleanup with pending settlement.
//   3. `client.shell.problems-describe`: differential real-vs-toy for client/shell/problems.ts (`isOwnError` &
//      `describeProblem` across resource kinds, base-path stripping, percent decoding, and script error suppression).
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { type EditWord, mountPageFrame } from "../../../client/shell/page-frame.ts";
import { PageTools } from "../../../client/shell/page-tools.ts";
import { describeProblem, isOwnError, type PageProblem, type RawProblem } from "../../../client/shell/problems.ts";
import { MAX_RELOADS } from "../../../client/shell/reload-state.ts";
import type { Word } from "../../../client/shell/editor-state.ts";
import type { Keys } from "../../../shared/browser/app-keys.ts";
import type { Event as AlertEvent } from "../../../shared/browser/alerts.ts";
import type { At } from "../../../shared/browser/save-mark.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

function makeClock(start = 50_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const origNow = Date.now;
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  Date.now = () => now;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { due: now + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    timers.delete(Number(id));
  }) as typeof clearTimeout;
  return {
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let best: [number, { due: number; fn: () => void }] | null = null;
        for (const e of timers) if (e[1].due <= target && (!best || e[1].due < best[1].due)) best = e;
        if (!best) break;
        timers.delete(best[0]);
        now = best[1].due;
        best[1].fn();
      }
      now = target;
    },
    pending: () => timers.size,
    restore() {
      Date.now = origNow;
      globalThis.setTimeout = origSet;
      globalThis.clearTimeout = origClear;
    },
  };
}

async function settled<T>(p: Promise<T>): Promise<T | "__PENDING__"> {
  let done = false;
  let val: T | undefined;
  void p.then((v) => {
    done = true;
    val = v;
  });
  for (let i = 0; i < 8; i++) await Promise.resolve();
  return done ? (val as T) : "__PENDING__";
}

class EventHub {
  listeners = new Map<string, Set<(e: unknown) => void>>();
  captures = new Map<string, boolean[]>();
  addEventListener(type: string, fn: (e: unknown) => void, opts?: { capture?: boolean; signal?: AbortSignal }) {
    if (opts?.signal?.aborted) return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
    this.captures.set(type, [...(this.captures.get(type) ?? []), !!opts?.capture]);
    opts?.signal?.addEventListener("abort", () => set!.delete(fn));
  }
  emit(type: string, e: unknown) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
  }
  count(type?: string): number {
    if (type) return this.listeners.get(type)?.size ?? 0;
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
}

// ============================================================================
// Law 1: client/shell/page-frame.ts (`mountPageFrame` boundary & lifecycle)
// ============================================================================

const FrameScenarioSchema = Schema.Literals(["postAndModeLifecycle", "navHelloAndOriginGuards", "activeDispatchAndCleanup"]);
type FrameScenario = typeof FrameScenarioSchema.Type;

function makeEditWord(): EditWord {
  return {
    doc: "doc-1",
    path: "index.html",
    me: { user: "alice", name: "Alice", color: "#123456" },
    tab: "tab-1",
    version: "v1",
  } as unknown as EditWord;
}

function runPageFrameScenario(scenario: FrameScenario): string[] {
  const bad: string[] = [];
  const clock = makeClock(100_000);
  const winHub = new EventHub();
  const docHub = new EventHub();
  const origWin = (globalThis as Record<string, unknown>).window;
  const origDoc = (globalThis as Record<string, unknown>).document;
  const origNav = (globalThis as Record<string, unknown>).navigator;
  const origErr = console.error;
  const origTimescale = (globalThis as Record<string, unknown>).__ergaTimescale;
  const origCheck = (globalThis as Record<string, unknown>).__ergaCheck;

  const ORIGIN = "https://doc-1.pages.example.net";
  let sameOriginAboutBlank = false;
  const postedDirect: { m: unknown; origin: string; transfer?: unknown[]; argc: number }[] = [];
  const replacedUrls: string[] = [];
  let focusCount = 0;

  const contentWindow = {
    location: {
      get href() {
        if (!sameOriginAboutBlank) throw new Error("SecurityError: blocked cross-origin frame");
        return "about:blank";
      },
      replace(u: string) {
        replacedUrls.push(u);
      },
    },
    postMessage(...args: unknown[]) {
      postedDirect.push({ m: args[0], origin: String(args[1]), transfer: args[2] as unknown[] | undefined, argc: args.length });
    },
  };
  const fakeFrame = {
    contentWindow,
    getBoundingClientRect: () => ({ left: 100, top: 50 }),
    focus: () => {
      focusCount++;
    },
    getAttribute: (k: string) => (k == "sandbox" ? "allow-scripts" : "clipboard-write"),
  };

  const sentViaFrames: { m: unknown; transfer?: unknown[] }[] = [];
  let framesSendResult = true;
  const reloadedQueries: string[] = [];
  let framesScale = 2;

  const winObj: Record<string, unknown> = {
    addEventListener: winHub.addEventListener.bind(winHub),
    ergaFrames: undefined,
  };
  (globalThis as Record<string, unknown>).window = winObj;
  (globalThis as Record<string, unknown>).document = { addEventListener: docHub.addEventListener.bind(docHub) };
  (globalThis as Record<string, unknown>).navigator = { platform: "MacIntel" };
  const errLogs: string[] = [];
  console.error = (...a: unknown[]) => errLogs.push(a.map(String).join(" "));

  let currentWord: Word = { mode: "view" };
  let isHere = true;
  const log: Record<string, unknown[]> = {
    key: [],
    press: [],
    pointer: [],
    activity: [],
    context: [],
    pressed: [],
    open: [],
    nav: [],
    reloadLoop: [],
    problem: [],
    save: [],
    alert: [],
    upload: [],
    uploadAct: [],
    uploadsAsk: [],
    load: [],
    steps: [],
    roomPort: [],
    keepPage: [],
  };
  let navChanged = true;

  try {
    const pf = mountPageFrame({
      frame: () => fakeFrame as unknown as HTMLIFrameElement,
      origin: ORIGIN,
      files: `${ORIGIN}/files/`,
      told: () => currentWord,
      edit: makeEditWord,
      here: () => isHere,
      onKey: (k: Keys) => log.key.push(k),
      onPress: () => log.press.push(1),
      onPointer: (x, y) => log.pointer.push([x, y]),
      onActivity: (kind) => log.activity.push(kind),
      onContext: (path, ctx) => log.context.push([path, ctx]),
      onPressed: (p) => log.pressed.push(p),
      onOpen: (path) => log.open.push(path),
      onNav: (path) => {
        log.nav.push(path);
        return navChanged;
      },
      onReloadLoop: (r) => log.reloadLoop.push(r),
      onProblem: (p, base) => log.problem.push([p, base]),
      onSave: (at: At) => log.save.push(at),
      onAlert: (ev: Extract<AlertEvent, { t: "raise" | "row" | "end" }>) => log.alert.push(ev),
      onUpload: (files, pt) => log.upload.push([files.length, pt]),
      onUploadAct: (path, act) => log.uploadAct.push([path, act]),
      onUploadsAsk: () => log.uploadsAsk.push(1),
      onLoad: () => log.load.push(1),
      onSteps: (on) => log.steps.push(on),
      onRoomPort: (port) => log.roomPort.push(port),
      onKeepPage: (id, path, text) => log.keepPage.push([id, path, text]),
    });

    const deliver = (data: unknown, origin = ORIGIN, source: unknown = contentWindow) => {
      winHub.emit("message", { data, origin, source });
    };

    if (scenario == "postAndModeLifecycle") {
      // 1. Without window.ergaFrames: same-origin about:blank MUST refuse post and NOT leak roomPort or call onUploadsAsk
      sameOriginAboutBlank = true;
      currentWord = { mode: "edit" } as Word;
      pf.say();
      checkEq(bad, "about-blank-refuses-post", [postedDirect.length, log.roomPort.length, log.uploadsAsk.length], [0, 0, 0]);

      // 2. Cross-origin frame: posts directly to c.origin with transfer port2 once, sets roomPortSent, calls onUploadsAsk
      sameOriginAboutBlank = false;
      (globalThis as Record<string, unknown>).__ergaTimescale = 4;
      (globalThis as Record<string, unknown>).__ergaCheck = true;
      pf.say();
      const firstPost = postedDirect[0];
      const firstMsg = firstPost?.m as Record<string, unknown>;
      checkEq(
        bad,
        "direct-edit-say-sends-port-once",
        [
          postedDirect.length,
          firstPost?.origin,
          firstPost?.argc,
          firstMsg?.type,
          firstMsg?.mode,
          firstMsg?.corners,
          firstMsg?.timescale,
          firstMsg?.check,
          firstPost?.transfer?.length,
          log.roomPort.length,
          log.uploadsAsk.length,
        ],
        [1, ORIGIN, 3, "erga-mode", "edit", [0, 0], 4, true, 1, 1, 1]
      );
      // Second say() in edit reuses roomPortSent (2-arg postMessage, no transfer; omits unset timescale/check)
      delete (globalThis as Record<string, unknown>).__ergaTimescale;
      delete (globalThis as Record<string, unknown>).__ergaCheck;
      pf.say();
      const secondMsg = postedDirect[1]?.m as Record<string, unknown>;
      checkEq(
        bad,
        "second-say-reuses-port-and-omits-unset-flags",
        [postedDirect.length, postedDirect[1]?.argc, "timescale" in secondMsg, "check" in secondMsg, log.roomPort.length],
        [2, 2, false, false, 1]
      );

      // 3. Switching to view resets roomPortSent and posts mode:"view"; inactive setNotes/setCorners/uploads/hello post nothing
      currentWord = { mode: "view" };
      pf.say();
      checkEq(bad, "view-mode-posts", postedDirect.at(-1)?.m, { type: "erga-mode", mode: "view" });
      const postsInView = postedDirect.length;
      deliver({ type: "erga-hello", deep: false });
      deliver({ type: "erga-nav", path: "other.html" });
      pf.setNotes(12);
      pf.setCorners(5, 6);
      pf.uploads([], []);
      checkEq(bad, "inactive-view-suppresses-edit-posts", postedDirect.length, postsInView);

      // 4. Standby with here() == false skips posting; here() == true sends port without calling onUploadsAsk
      currentWord = { mode: "standby" } as Word;
      isHere = false;
      const beforeStandby = postedDirect.length;
      pf.say();
      checkEq(bad, "standby-not-here-skips", postedDirect.length, beforeStandby);

      isHere = true;
      const asksBefore = log.uploadsAsk.length;
      pf.say();
      checkEq(
        bad,
        "standby-here-sends-port-no-uploads-ask",
        [
          (postedDirect.at(-1)?.m as Record<string, unknown>)?.mode,
          postedDirect.at(-1)?.transfer?.length,
          log.roomPort.length,
          log.uploadsAsk.length,
        ],
        ["standby", 1, 2, asksBefore]
      );

      // 5. With window.ergaFrames installed, post() delegates to ergaFrames.send (false cleans up channel)
      winObj.ergaFrames = {
        send: (m: unknown, transfer?: unknown[]) => {
          sentViaFrames.push({ m, transfer });
          return framesSendResult;
        },
        reload: (q: string) => reloadedQueries.push(q),
        scale: () => framesScale,
      };
      currentWord = { mode: "view" };
      pf.say();
      currentWord = { mode: "edit" } as Word;
      framesSendResult = false;
      pf.say();
      checkEq(bad, "ergaFrames-send-false-no-roomPort", [sentViaFrames.length, log.roomPort.length], [2, 2]);
      framesSendResult = true;
      pf.say();
      checkEq(bad, "ergaFrames-send-true-delivers-roomPort", [sentViaFrames.length, log.roomPort.length], [3, 3]);

      pf.dispose();
      return bad;
    }

    if (scenario == "navHelloAndOriginGuards") {
      // Wrong origin, wrong source, and malformed message MUST all be ignored
      currentWord = { mode: "edit" } as Word;
      deliver({ type: "erga-press" }, "https://evil.example.com", contentWindow);
      deliver({ type: "erga-press" }, ORIGIN, {});
      deliver({ type: "erga-unknown" }, ORIGIN, contentWindow);
      deliver(null, ORIGIN, contentWindow);
      checkEq(bad, "wrong-origin-source-or-payload-ignored", log.press.length, 0);

      // Non-active (view/standby): allows problem, steps, keep-page, save; BLOCKS all editor-only messages
      currentWord = { mode: "view" };
      deliver({ type: "erga-problem", problem: { kind: "resource", tag: "img", url: "x.png" }, base: "/" });
      deliver({ type: "erga-steps", on: true });
      deliver({ type: "erga-keep-page", id: 7, path: "index.html", text: "<h1>ok</h1>" });
      deliver({ type: "erga-save", at: "saved" });
      deliver({ type: "erga-press" });
      deliver({ type: "erga-open", path: "sub.html" });
      deliver({ type: "erga-reload", reason: "mismatch" });
      deliver({ type: "erga-typed", text: "hi" });
      checkEq(
        bad,
        "non-active-allows-safe-and-blocks-editor-only",
        [log.problem.length, log.steps, log.keepPage, log.save, log.press.length, log.open.length, log.pressed.length],
        [1, [true], [[7, "index.html", "<h1>ok</h1>"]], ["saved"], 0, 0, 0]
      );

      // erga-nav in standby calls say() and sets roomPortByNav=true so immediate erga-hello does NOT reset roomPortSent!
      currentWord = { mode: "standby" } as Word;
      deliver({ type: "erga-nav", path: "deck.html" });
      checkEq(bad, "nav-in-standby-sends-port", [log.nav, log.roomPort.length], [["deck.html"], 1]);
      deliver({ type: "erga-hello", deep: false });
      checkEq(bad, "hello-after-standby-nav-loads-keeps-port", [log.load.length, log.roomPort.length], [1, 1]);
      // Next edit say() reuses that port rather than sending a duplicate MessageChannel!
      currentWord = { mode: "edit" } as Word;
      pf.say();
      checkEq(bad, "edit-after-standby-nav-reuses-port", log.roomPort.length, 1);

      // Standalone erga-hello in edit DOES reset roomPortSent, calls say(), and sends erga-out if signedOut()
      pf.signedOut();
      const outPostsBefore = postedDirect.filter((p) => (p.m as { type: string }).type == "erga-out").length;
      deliver({ type: "erga-hello", deep: false });
      const outPostsAfter = postedDirect.filter((p) => (p.m as { type: string }).type == "erga-out").length;
      checkEq(bad, "standalone-hello-resets-port-and-sends-out", [log.roomPort.length, outPostsBefore, outPostsAfter], [2, 1, 2]);

      pf.dispose();
      return bad;
    }

    // activeDispatchAndCleanup
    winObj.ergaFrames = {
      send: (m: unknown, transfer?: unknown[]) => {
        sentViaFrames.push({ m, transfer });
        return true;
      },
      reload: (q: string) => reloadedQueries.push(q),
      scale: () => framesScale,
    };
    currentWord = { mode: "edit" } as Word;

    // Editor-only messages dispatch cleanly when active
    deliver({ type: "erga-key", keys: { key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false } });
    deliver({ type: "erga-press" });
    deliver({ type: "erga-alert", op: "end", key: "disk" });
    deliver({ type: "erga-alert", bogus: true }); // ignored
    deliver({ type: "erga-upload", files: [{ file: new File(["x"], "a.txt"), path: "a.txt" }], point: { x: 10, y: 20 } });
    deliver({ type: "erga-uploads-ask" });
    deliver({ type: "erga-upload-act", path: "a.txt", action: "cancel" });
    deliver({ type: "erga-pointer", x: 5, y: 7, tap: true }); // tap ignored
    deliver({ type: "erga-pointer", x: 5, y: 7, tap: false }); // left=100+5*2=110, top=50+7*2=64
    deliver({ type: "erga-activity", kind: "key", keys: { key: "a", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false } });
    deliver({ type: "erga-activity", kind: "focus" });
    deliver({
      type: "erga-context",
      path: "index.html",
      context: { line: 1, endLine: 1, lineText: "hi", near: { html: "<p>hi</p>", htmlFrom: 0, line: 1, column: 0 } },
    });
    deliver({ type: "erga-typed", text: "hello" });
    deliver({ type: "erga-open", path: "other.html" });

    checkEq(
      bad,
      "active-dispatch-all-handlers",
      [
        log.key.length,
        log.press.length,
        log.alert,
        log.upload,
        log.uploadsAsk.length,
        log.uploadAct,
        log.pointer,
        log.activity,
        log.pressed.length,
        log.context.length,
        log.open,
      ],
      [
        1,
        1,
        [{ t: "end", key: "page/disk" }],
        [[1, { x: 10, y: 20 }]],
        1,
        [["a.txt", "cancel"]],
        [[110, 64]],
        ["key", "focus"],
        2,
        1,
        ["other.html"],
      ]
    );

    // PAGE_KEY isolation on act() (with and without row)
    checkEq(bad, "act-rejects-non-page-key", pf.act("shell/save", "retry"), false);
    const sentBeforeAct = sentViaFrames.length;
    checkEq(bad, "act-accepts-page-key", pf.act("page/disk", "retry", "row-1"), true);
    checkEq(bad, "act-strips-prefix", sentViaFrames[sentBeforeAct]?.m, {
      type: "erga-alert-act",
      key: "disk",
      action: "retry",
      row: "row-1",
    });
    checkEq(bad, "act-without-row-omits-row", pf.act("page/disk", "dismiss"), true);
    checkEq(bad, "act-no-row-shape", sentViaFrames[sentBeforeAct + 1]?.m, {
      type: "erga-alert-act",
      key: "disk",
      action: "dismiss",
    });

    // Reload loop breaker: erga-nav with onNav=false does NOT reset reload count; onNav=true DOES reset it
    for (let i = 0; i < MAX_RELOADS; i++) deliver({ type: "erga-reload", reason: "digest" });
    navChanged = false;
    deliver({ type: "erga-nav", path: "index.html" });
    checkEq(
      bad,
      "reloads-up-to-limit",
      [reloadedQueries.length, reloadedQueries[0], log.reloadLoop.length],
      [MAX_RELOADS, "?erga-edit", 0]
    );
    deliver({ type: "erga-reload", reason: "digest" });
    const stops1 = sentViaFrames.filter((x) => (x.m as { type: string }).type == "erga-reload-stop").length;
    deliver({ type: "erga-reload", reason: "digest" }); // already stopped -> still sends erga-reload-stop, no extra onReloadLoop
    const stops2 = sentViaFrames.filter((x) => (x.m as { type: string }).type == "erga-reload-stop").length;
    checkEq(
      bad,
      "reload-loop-stops-logs-and-emits-stop",
      [log.reloadLoop, stops1, stops2, errLogs[0]?.includes(`after ${MAX_RELOADS} reloads (digest)`)],
      [["digest"], 1, 2, true]
    );
    navChanged = true;
    deliver({ type: "erga-nav", path: "other.html" });
    for (let i = 0; i < MAX_RELOADS; i++) deliver({ type: "erga-reload", reason: "" });
    deliver({ type: "erga-reload", reason: "" });
    checkEq(bad, "reload-loop-empty-reason-no-parens", errLogs.at(-1)?.endsWith(`after ${MAX_RELOADS} reloads`), true);

    // load() resets reload loop and URL-encodes path segments; focus() calls frame.focus()
    pf.load("folder/my page.html");
    pf.focus();
    const reloadsBeforeAfterLoad = reloadedQueries.length;
    deliver({ type: "erga-reload", reason: "after-load" });
    checkEq(
      bad,
      "load-encodes-resets-reloads-and-focus",
      [replacedUrls, focusCount, reloadedQueries.length],
      [[`${ORIGIN}/files/folder/my%20page.html`], 1, reloadsBeforeAfterLoad + 1]
    );

    // setNotes, setCorners (dedup only when BOTH equal), uploads, uploadsOf, removeUpload
    const beforeAux = sentViaFrames.length;
    pf.setNotes(24);
    pf.setNotes(24); // deduped
    pf.setCorners(10, 20);
    pf.setCorners(10, 20); // deduped
    pf.setCorners(10, 25); // only right changed -> must still post!
    pf.uploads([], ["a.png"]);
    pf.uploadsOf({});
    pf.removeUpload("a.png");
    checkEq(
      bad,
      "aux-posts-and-dedup",
      sentViaFrames.slice(beforeAux).map((x) => (x.m as { type: string }).type),
      ["erga-notes", "erga-corners", "erga-corners", "erga-uploads", "erga-uploads-of", "erga-upload-remove"]
    );

    // Mod key tracking (capture=true on keydown/keyup) + keyup + blur + visibilitychange + dispose()
    checkEq(bad, "mod-listeners-capture-true", [winHub.captures.get("keydown"), winHub.captures.get("keyup")], [[true], [true]]);
    const beforeMod = sentViaFrames.length;
    winHub.emit("keydown", { key: "Meta", metaKey: true, ctrlKey: false });
    winHub.emit("keydown", { key: "Meta", metaKey: true, ctrlKey: false }); // deduped
    winHub.emit("keyup", { key: "Meta", metaKey: false, ctrlKey: false });
    winHub.emit("keydown", { key: "Meta", metaKey: true, ctrlKey: false });
    winHub.emit("blur", {});
    winHub.emit("keydown", { key: "Meta", metaKey: true, ctrlKey: false });
    docHub.emit("visibilitychange", {});
    checkEq(
      bad,
      "mod-key-and-blur-visibility",
      sentViaFrames.slice(beforeMod).map((x) => x.m),
      [
        { type: "erga-mod", on: true },
        { type: "erga-mod", on: false },
        { type: "erga-mod", on: true },
        { type: "erga-mod", on: false },
        { type: "erga-mod", on: true },
        { type: "erga-mod", on: false },
      ]
    );
    checkEq(bad, "listeners-before-dispose", [winHub.count(), docHub.count()], [4, 1]);
    pf.dispose();
    checkEq(bad, "listeners-after-dispose", [winHub.count(), docHub.count()], [0, 0]);
    return bad;
  } finally {
    clock.restore();
    console.error = origErr;
    (globalThis as Record<string, unknown>).window = origWin;
    (globalThis as Record<string, unknown>).document = origDoc;
    (globalThis as Record<string, unknown>).navigator = origNav;
    (globalThis as Record<string, unknown>).__ergaTimescale = origTimescale;
    (globalThis as Record<string, unknown>).__ergaCheck = origCheck;
  }
}

defineOracle<{ scenario: FrameScenario }, { scenario: FrameScenario }, null>({
  id: "client.shell.page-frame-boundary",
  owns: ["client/shell/page-frame.ts"],
  law: {
    id: "client.shell.page-frame-boundary.law",
    statement:
      "mountPageFrame enforces strict frame source/origin checks, blocks editor-only messages when inactive, refuses posting to about:blank and cleans up MessageChannels on failed send, preserves roomPort across erga-nav->erga-hello in standby, isolates page alerts under page/, breaks reload loops, and removes all listeners on dispose().",
    authority: "client/shell/page-frame.ts",
  },
  histories: {
    fixed: [
      { name: "post-and-mode-lifecycle", history: { scenario: "postAndModeLifecycle" } },
      { name: "nav-hello-and-origin-guards", history: { scenario: "navHelloAndOriginGuards" } },
      { name: "active-dispatch-and-cleanup", history: { scenario: "activeDispatchAndCleanup" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: (h, obs) => obs("failures", runPageFrameScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.shell.page-frame-boundary.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-wrong-origin-message-accepted",
      law: "client.shell.page-frame-boundary.law",
      difference: /wrong-origin/,
      history: "nav-hello-and-origin-guards",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["wrong-origin-source-or-payload-ignored: got 1, expected 0"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/shell/page-tools.ts (`PageTools` RPC boundary & disposal)
// ============================================================================

async function runPageToolsScenario(): Promise<string[]> {
  const bad: string[] = [];
  const clock = makeClock(10_000);
  const winHub = new EventHub();
  const origWin = (globalThis as Record<string, unknown>).window;
  const ORIGIN = "https://doc-1.pages.example.net";
  const posted: { msg: Record<string, unknown>; origin: string }[] = [];
  const cw = {
    postMessage(msg: Record<string, unknown>, origin: string) {
      posted.push({ msg, origin });
    },
  };
  const fakeFrame = {
    contentWindow: cw,
    getAttribute: (k: string) => (k == "sandbox" ? "allow-scripts" : "camera"),
  };
  (globalThis as Record<string, unknown>).window = { addEventListener: winHub.addEventListener.bind(winHub) };

  try {
    const pt = new PageTools(() => fakeFrame as unknown as HTMLIFrameElement, ORIGIN);

    // 1. Valid reply resolves after ignoring wrong origin, wrong source, wrong message type, and wrong id
    const p1 = pt.live({ kind: "click", selector: "#go" }, 5000);
    checkEq(
      bad,
      "ask-1-posted",
      [posted[0]?.origin, posted[0]?.msg],
      [ORIGIN, { type: "erga-live", req: { kind: "click", selector: "#go" }, frame: { sandbox: "allow-scripts", allow: "camera" }, id: 1 }]
    );
    winHub.emit("message", { source: cw, origin: "https://evil.example.com", data: { type: "erga-lived", id: 1, result: { ok: true } } });
    winHub.emit("message", { source: {}, origin: ORIGIN, data: { type: "erga-lived", id: 1, result: { ok: true } } });
    winHub.emit("message", { source: cw, origin: ORIGIN, data: { type: "erga-keep-page", id: 1, path: "a.html", text: "x" } });
    winHub.emit("message", { source: cw, origin: ORIGIN, data: { type: "erga-lived", id: 99, result: { ok: true } } });
    checkEq(bad, "still-waiting-after-spoofs", clock.pending(), 1);
    winHub.emit("message", { source: cw, origin: ORIGIN, data: { type: "erga-lived", id: 1, result: { clicked: "#go" } } });
    checkEq(bad, "valid-reply-resolves-and-clears-timer", [await settled(p1), clock.pending()], [{ clicked: "#go" }, 0]);

    // 2. Non-object reply from untrusted page falls back to timeout error
    const p2 = pt.live({ kind: "key", key: "Enter" }, 5000);
    winHub.emit("message", { source: cw, origin: ORIGIN, data: { type: "erga-lived", id: 2, result: "not-an-object" } });
    checkEq(bad, "non-object-reply-rejected", await settled(p2), { error: "The page didn't answer in time." });

    // 3. Timeout settles with error at exact `wait` ms
    const p3 = pt.live({ kind: "key", key: "Tab" }, 2500);
    clock.advance(2499);
    checkEq(bad, "not-timed-out-early", clock.pending(), 1);
    clock.advance(1);
    checkEq(bad, "timeout-at-exact-wait", [await settled(p3), clock.pending()], [{ error: "The page didn't answer in time." }, 0]);

    // 4. dispose() settles pending requests, clears timers, removes window listener, and blocks future asks
    const p4 = pt.live({ kind: "key", key: "Escape" }, 8000);
    checkEq(bad, "listener-active-before-dispose", [winHub.count("message"), clock.pending()], [1, 1]);
    pt.dispose();
    checkEq(
      bad,
      "dispose-settles-and-cleans",
      [await settled(p4), winHub.count("message"), clock.pending()],
      [{ error: "The page didn't answer in time." }, 0, 0]
    );
    const countAfterDispose = posted.length;
    const p5 = await settled(pt.live({ kind: "click", selector: "#after" }, 1000));
    checkEq(bad, "ask-after-dispose-no-post", [p5, posted.length], [{ error: "The page didn't answer in time." }, countAfterDispose]);
  } finally {
    clock.restore();
    (globalThis as Record<string, unknown>).window = origWin;
  }
  return bad;
}

defineOracle<{ run: "matrix" }, { run: "matrix" }, null>({
  id: "client.shell.page-tools-rpc",
  owns: ["client/shell/page-tools.ts"],
  law: {
    id: "client.shell.page-tools-rpc.law",
    statement:
      "PageTools validates iframe source/origin/type/id on erga-lived replies, rejects non-object payloads, times out after wait ms, and settles pending calls while removing listeners on dispose().",
    authority: "client/shell/page-tools.ts",
  },
  histories: { fixed: [{ name: "rpc-origin-timeout-and-dispose", history: { run: "matrix" } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runPageToolsScenario()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.shell.page-tools-rpc.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-spoofed-origin-reply-resolving",
      law: "client.shell.page-tools-rpc.law",
      difference: /still-waiting-after-spoofs/,
      history: "rpc-origin-timeout-and-dispose",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["still-waiting-after-spoofs: got 0, expected 1"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: client/shell/problems.ts (`isOwnError` + `describeProblem` differential)
// ============================================================================

const OWN_PREFIX = new URL("../../../client/shell/", import.meta.url).href;
const ProblemHistorySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("resource"),
    tag: Schema.Literals(["link", "script", "img", "audio"]),
    url: Schema.Literals([
      "https://doc.pages.example.net/doc/my%20file.css",
      "https://doc.pages.example.net/other/x.js",
      "https://cdn.example.com/pic.png",
      "https://doc.pages.example.net/doc/%ZZbad.png",
    ]),
  }),
  Schema.Struct({
    kind: Schema.Literal("script"),
    message: Schema.Literals(["TypeError: boom", "Script error", "Script error.", "ResizeObserver loop completed"]),
    file: Schema.Literals([
      "",
      "https://doc.pages.example.net/doc/app.js",
      "about:srcdoc",
      `${OWN_PREFIX}editor.js`,
      "https://cdn.example.com/lib.js",
    ]),
    line: Schema.Literals([0, 42]),
    stackKind: Schema.Literals(["none", "own", "page"]),
  }),
]);
type ProblemHistory = typeof ProblemHistorySchema.Type;

function runProblem(h: ProblemHistory, mode: "real" | "toy"): { own: boolean | null; described: PageProblem | null } {
  const origin = "https://doc.pages.example.net";
  const base = "/doc/";
  const raw: RawProblem =
    h.kind == "resource"
      ? { kind: "resource", tag: h.tag, url: h.url }
      : {
          kind: "script",
          message: h.message,
          file: h.file,
          line: h.line,
          ...(h.stackKind == "own"
            ? { stack: `Error\n  at fn (${OWN_PREFIX}chunk.js:1:2)` }
            : h.stackKind == "page"
              ? { stack: "Error\n  at fn (https://doc.pages.example.net/doc/app.js:3:4)" }
              : {}),
        };

  if (mode == "real") {
    return {
      own: raw.kind == "script" ? isOwnError(raw) : null,
      described: describeProblem(raw, base, origin),
    };
  }

  const local = (u: string) => {
    try {
      const url = new URL(u, origin + base);
      return url.origin == origin && url.pathname.startsWith(base) ? decodeURIComponent(url.pathname.slice(base.length)) : u;
    } catch {
      return u;
    }
  };
  if (raw.kind == "resource") {
    const what = raw.tag == "link" ? "stylesheet" : raw.tag == "script" ? "script" : raw.tag == "img" ? "image" : "file";
    const name = local(raw.url);
    return {
      own: null,
      described: {
        key: `resource:${name}`,
        title: `The ${what} “${name}” didn't load`,
        detail: "The page may not look or work as it should.",
        fix: `The page refers to the ${what} “${name}”, but it fails to load in the browser. Find out why (a wrong path, a missing file) and fix it.`,
      },
    };
  }
  const f = raw.file || raw.stack?.match(/(?:https?|file):\/\/[^\s)]+/)?.[0] || "";
  const own = f.startsWith(OWN_PREFIX);
  if ((/^Script error\.?$/.test(raw.message) && !raw.file) || /^ResizeObserver loop/.test(raw.message) || own) {
    return { own, described: null };
  }
  const where =
    raw.file && !/srcdoc/.test(raw.file)
      ? ` (${local(raw.file)}${raw.line ? `, line ${raw.line}` : ""})`
      : raw.line
        ? ` (the page's inline script, line ${raw.line})`
        : "";
  return {
    own,
    described: {
      key: `script:${raw.message}`,
      title: "The page's script hit an error",
      detail: `${raw.message}${where}`,
      fix: `The page's script throws an error in the browser: “${raw.message}”${where}. Find the cause and fix it.`,
    },
  };
}

defineOracle<ProblemHistory, ProblemHistory, ReturnType<typeof runProblem>>({
  id: "client.shell.problems-describe",
  owns: ["client/shell/problems.ts"],
  law: {
    id: "client.shell.problems-describe.law",
    statement:
      "describeProblem maps resource failures with base-stripped decoded local names, suppresses cross-origin Script error, ResizeObserver loop, and editor-own errors (by file or stack), and formats page/inline script errors deterministically.",
    authority: "client/shell/problems.ts",
  },
  arbitrary: Arbitrary.schema(ProblemHistorySchema),
  histories: {
    fixedSeeds: [761, 762],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "resource-local-decoded-stylesheet",
        history: { kind: "resource", tag: "link", url: "https://doc.pages.example.net/doc/my%20file.css" },
      },
      {
        name: "resource-bad-percent-fallback",
        history: { kind: "resource", tag: "audio", url: "https://doc.pages.example.net/doc/%ZZbad.png" },
      },
      {
        name: "script-suppressed-own-stack",
        history: { kind: "script", message: "TypeError: boom", file: "", line: 42, stackKind: "own" },
      },
      {
        name: "script-suppressed-cross-origin",
        history: { kind: "script", message: "Script error.", file: "", line: 0, stackKind: "none" },
      },
      {
        name: "script-suppressed-resize-observer",
        history: {
          kind: "script",
          message: "ResizeObserver loop completed",
          file: "https://doc.pages.example.net/doc/app.js",
          line: 42,
          stackKind: "none",
        },
      },
      {
        name: "script-inline-srcdoc-with-line",
        history: { kind: "script", message: "TypeError: boom", file: "about:srcdoc", line: 42, stackKind: "none" },
      },
    ],
  },
  model: (h) => runProblem(h, "toy"),
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runProblem(h, "real")) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runProblem(h, "toy")) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("client.shell.problems-describe.law", "out", "missing out");
    return differs("client.shell.problems-describe.law", "out", actual, expected, "problems description diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-own-editor-error-leaked-as-page-problem",
      law: "client.shell.problems-describe.law",
      difference: /diverged/,
      history: "script-suppressed-own-stack",
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint == "out" ? { ...o, value: { own: false, described: { key: "x", title: "x", detail: "x", fix: "x" } } } : o
        ),
    },
  ],
  determinism: true,
});
