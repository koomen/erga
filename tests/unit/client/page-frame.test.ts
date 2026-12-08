// Unit tests for client/shell/page-frame.ts and client/shell/page-tools.ts using Effect 4 `TestClock`, `Scope`,
// and test layers: verifies scoped listener cleanup, FIFO `erga-nav` -> `erga-hello` ordering, `TestClock`-driven
// reload-loop windows, `FrameNotReadyError`, Schema rejection of untrusted payloads, and `PageTools` timeouts.

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import type { Word } from "../../../client/shell/editor-state";
import { mountPageFrameEffect, PageFrameEnv, postToFrame, type PageFrameConfig } from "../../../client/shell/page-frame";
import { makePageTools, PageToolsEnv } from "../../../client/shell/page-tools";
import { RELOAD_WINDOW_MS } from "../../../client/shell/reload-state";

const ORIGIN = "https://doc1.erga-pages.dev";
const flush = Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow));

function makeFakeFrame(crossOrigin = true) {
  const posted: { msg: unknown; origin: string }[] = [];
  let replaced: string | null = null;
  let focused = 0;
  let isCross = crossOrigin;
  const contentWindow = {
    get location() {
      return {
        get href() {
          if (isCross) throw new Error("cross-origin");
          return "about:blank";
        },
        replace(url: string) {
          replaced = url;
        },
      };
    },
    postMessage(msg: unknown, origin: string) {
      posted.push({ msg, origin });
    },
  };
  const el = {
    contentWindow,
    focus: () => void focused++,
    getBoundingClientRect: () => ({ left: 100, top: 50 }),
    getAttribute: (name: string) => (name == "sandbox" ? "allow-scripts" : "autoplay"),
  } as unknown as HTMLIFrameElement;
  return {
    el,
    posted,
    get replaced() {
      return replaced;
    },
    get focused() {
      return focused;
    },
    setCrossOrigin: (v: boolean) => {
      isCross = v;
    },
  };
}

function makeFrameTestEnv() {
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const docListeners = new Map<string, Set<(e: unknown) => void>>();
  const reloads: string[] = [];
  const errors: string[] = [];

  const layer = Layer.succeed(PageFrameEnv, {
    listenWindow: (type, fn) =>
      Effect.sync(() => {
        let set = winListeners.get(type);
        if (!set) winListeners.set(type, (set = new Set()));
        set.add(fn as (e: unknown) => void);
        return () => void set!.delete(fn as (e: unknown) => void);
      }),
    listenDocument: (type, fn) =>
      Effect.sync(() => {
        let set = docListeners.get(type);
        if (!set) docListeners.set(type, (set = new Set()));
        set.add(fn as (e: unknown) => void);
        return () => void set!.delete(fn as (e: unknown) => void);
      }),
    reloadFrame: (q) => Effect.sync(() => void reloads.push(q)),
    frameScale: Effect.succeed(2),
    testGlobals: Effect.succeed({}),
    logError: (m) => Effect.sync(() => void errors.push(m)),
  });

  const emitMessage = (source: unknown, origin: string, data: unknown) => {
    for (const fn of winListeners.get("message") ?? []) fn({ source, origin, data });
  };

  const listenerCount = () => [...winListeners.values(), ...docListeners.values()].reduce((n, s) => n + s.size, 0);

  return { layer, reloads, errors, emitMessage, listenerCount };
}

function baseConfig(frame: () => HTMLIFrameElement, overrides: Partial<PageFrameConfig> = {}): PageFrameConfig {
  let pagePath = "index.html";
  return {
    frame,
    origin: ORIGIN,
    files: `${ORIGIN}/files/`,
    told: (): Word => ({ mode: "edit", key: "k1" }),
    edit: (key) => ({
      doc: "https://erga.test/d/doc1",
      key,
      me: { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" },
      path: pagePath,
      tab: "t1",
    }),
    here: () => true,
    onKey: () => {},
    onPress: () => {},
    onPointer: () => {},
    onActivity: () => {},
    onContext: () => {},
    onPressed: () => {},
    onOpen: () => {},
    onNav: (path) => {
      const next = path || "index.html";
      const changed = next != pagePath;
      pagePath = next;
      return changed;
    },
    onReloadLoop: () => {},
    onProblem: () => {},
    onSave: () => {},
    onAlert: () => {},
    onUpload: () => {},
    onUploadAct: () => {},
    onUploadsAsk: () => {},
    onLoad: () => {},
    onSteps: () => {},
    ...overrides,
  };
}

test("postToFrame fails with typed FrameNotReadyError on same-origin frame and posts once cross-origin", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const f = makeFakeFrame(false);
      const err = yield* Effect.flip(postToFrame(f.el, ORIGIN, { type: "erga-out" }));
      expect(err._tag).toBe("FrameNotReadyError");
      expect(err.reason).toBe("same-origin");
      expect(f.posted).toEqual([]);

      f.setCrossOrigin(true);
      yield* postToFrame(f.el, ORIGIN, { type: "erga-out" });
      expect(f.posted).toEqual([{ msg: { type: "erga-out" }, origin: ORIGIN }]);
    })
  ));

test("mountPageFrameEffect preserves FIFO erga-nav -> erga-hello order, drops invalid payloads, and cleans up all 5 listeners on Scope close", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const env = makeFrameTestEnv();
      const f = makeFakeFrame(true);
      const loads: number[] = [];
      const pointers: [number, number][] = [];
      const scope = yield* Scope.make();

      yield* mountPageFrameEffect(
        baseConfig(() => f.el, {
          onLoad: () => loads.push(1),
          onPointer: (x, y) => pointers.push([x, y]),
        })
      ).pipe(Scope.provide(scope), Effect.provide(env.layer));

      // All 5 listeners acquired.
      expect(env.listenerCount()).toBe(5);

      // Invalid origin, traversal nav path, and malformed pointer are safely dropped.
      env.emitMessage(f.el.contentWindow, "https://evil.example", { type: "erga-hello", deep: false });
      env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-nav", path: "../secret.html" });
      env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-pointer", x: Number.NaN, y: 10 });
      yield* flush;
      expect(loads).toEqual([]);
      expect(pointers).toEqual([]);

      // FIFO erga-nav followed immediately by erga-hello updates pagePath BEFORE erga-mode is posted.
      env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-nav", path: "sub/page.html" });
      env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-hello", deep: false });
      env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-pointer", x: 10, y: 20, tap: false });
      yield* flush;

      expect(loads.length).toBe(1);
      expect(f.posted[0]?.msg).toMatchObject({ type: "erga-mode", mode: "edit", path: "sub/page.html" });
      expect(pointers).toEqual([[120, 90]]);

      // Closing the Scope removes all 5 DOM listeners cleanly.
      yield* Scope.close(scope, Exit.void);
      expect(env.listenerCount()).toBe(0);
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("mountPageFrameEffect drives reload-loop guard deterministically with TestClock", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const env = makeFrameTestEnv();
        const f = makeFakeFrame(true);
        const loops: string[] = [];

        yield* mountPageFrameEffect(
          baseConfig(() => f.el, {
            onReloadLoop: (reason) => loops.push(reason),
          })
        ).pipe(Effect.provide(env.layer));

        // 2 reloads within window -> allowed; 3rd stops the loop and posts erga-reload-stop.
        env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-reload", reason: "digest" });
        yield* TestClock.adjust("500 millis");
        env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-reload", reason: "digest" });
        yield* TestClock.adjust("500 millis");
        env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-reload", reason: "digest" });
        yield* flush;

        expect(env.reloads).toEqual(["?erga-edit", "?erga-edit"]);
        expect(loops).toEqual(["digest"]);
        expect(f.posted.at(-1)).toEqual({ msg: { type: "erga-reload-stop" }, origin: ORIGIN });

        // Navigating to a new page resets the reload budget; quiet gap >= RELOAD_WINDOW_MS also avoids tripping.
        env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-nav", path: "other.html" });
        yield* flush;
        env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-reload", reason: "sync" });
        yield* flush;
        yield* TestClock.adjust(`${RELOAD_WINDOW_MS + 100} millis`);
        env.emitMessage(f.el.contentWindow, ORIGIN, { type: "erga-reload", reason: "sync" });
        yield* flush;
        expect(env.reloads.length).toBe(4);
      })
    ).pipe(Effect.provide(TestClock.layer()))
  ));

test("makePageTools correlates out-of-order Deferred replies by id and times out cleanly via TestClock", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const f = makeFakeFrame(true);
        let listener: ((e: MessageEvent) => void) | null = null;
        const toolsLayer = Layer.succeed(PageToolsEnv, {
          listenMessage: (fn) =>
            Effect.sync(() => {
              listener = fn;
              return () => {
                if (listener === fn) listener = null;
              };
            }),
        });

        const tools = yield* makePageTools(() => f.el, ORIGIN).pipe(Effect.provide(toolsLayer));

        const req1 = yield* Effect.forkChild(tools.live({ op: "log" } as never, 2000));
        const req2 = yield* Effect.forkChild(tools.live({ op: "log" } as never, 2000));
        yield* flush;

        // Reply to id=2 BEFORE id=1 (out-of-order); let id=1 time out at 2000 ms.
        listener!({
          source: f.el.contentWindow,
          origin: ORIGIN,
          data: { type: "erga-lived", id: 2, result: { ok: "second" } },
        } as unknown as MessageEvent);
        expect(yield* Fiber.join(req2)).toEqual({ ok: "second" } as never);

        yield* TestClock.adjust("2000 millis");
        expect(yield* Fiber.join(req1)).toEqual({ error: "The page didn't answer in time." });
      })
    ).pipe(Effect.provide(TestClock.layer()))
  ));
