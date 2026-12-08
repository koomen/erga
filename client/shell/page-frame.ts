// The document's page, in the viewer's one frame on its own origin: the viewer's one word to the editor in it (edit or
// standby, with the edit key, or view: contracts/page/mode.ts), and what the page's first script (page-runtime/reader/reader.ts, Erga's)
// tells the viewer while editing: the viewer's shortcuts pressed in the page, a press on it, a link to another of the document's pages, the page's
// problems. The editor itself asks for one thing: the page loaded again (erga-reload), which the viewer does with the
// page's view kept (viewer-frames.ts). It says how far its edits are saved (erga-save: shared/browser/save-mark.ts). And it
// raises its alerts (shared/browser/alerts.ts), and hears their buttons; it
// hands over the files a person dropped on the page (erga-upload), and hears each one's state (erga-uploads).
// Everything that comes from the page is checked: the page itself could have sent it.
//
// Prototype branch (`effect-client-prototype`): wraps the pure `stepReload` state machine in an Effect 4 `Scope`
// (acquiring and cleaning up all 5 DOM listeners), decodes every incoming message with `decodeFromPageEffect`
// (`Schema` + typed `InvalidPageMessage`), serializes frame messages in a FIFO `Queue`, reads `Clock.currentTimeMillis`
// for reload-loop windows, and replaces the bare cross-origin probe `catch {}` with typed `FrameNotReadyError`.
//
// Trap: a frame can navigate to another page of the document on its own (e.g. a link clicked before the editor
// attached, a page script, or frame Back/Forward). `erga-nav` arrives before `erga-hello` and must sync `pagePath`
// before `erga-hello` calls `say()`; otherwise `erga-mode` names the previous page and the frame loops on sourceDigest
// mismatch against `meta[name="erga-page"]`.

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import { decodeFromPageEffect, type FromPage, type PageContext, type PageUploadFile, type ToPage } from "../../contracts/page/messages";
import type { EditMode } from "../../contracts/page/mode";
import type { Pending } from "../../contracts/room/socket";
import { readMessage, type AlertAct, type Event as AlertEvent } from "../../shared/browser/alerts";
import { followMod, type Keys } from "../../shared/browser/app-keys";
import type { At } from "../../shared/browser/save-mark";
import type { PageFile } from "../../shared/browser/uploads";
import type { Pressed } from "../../shared/feedback-context";
import type { Word } from "./editor-state";
import type { RawProblem } from "./problems";
import { initial as initialReload, step as stepReload, type ReloadState } from "./reload-state";

/** What the keys of the page's alerts start with here: the page can't name one of the viewer's own. */
const PAGE_KEY = "page/";

/** What "edit" says, but the notes, the corners and the tests' settings, which this adds. */
export type EditWord = Omit<Exclude<EditMode, { mode: "view" }>, "type" | "mode" | "notes" | "corners" | "timescale" | "check">;

/** Typed error when posting to a frame whose document is missing or still on the shell's own origin (`about:blank`). */
export class FrameNotReadyError extends Data.TaggedError("FrameNotReadyError")<{
  readonly reason: "no-window" | "same-origin";
}> {}

/** Environment dependencies for `mountPageFrameEffect`, swapped with a test layer + `TestClock` in unit tests. */
export interface PageFrameEnvShape {
  readonly listenWindow: <K extends keyof WindowEventMap>(
    type: K,
    listener: (ev: WindowEventMap[K]) => void,
    capture?: boolean
  ) => Effect.Effect<() => void>;
  readonly listenDocument: <K extends keyof DocumentEventMap>(
    type: K,
    listener: (ev: DocumentEventMap[K]) => void
  ) => Effect.Effect<() => void>;
  readonly reloadFrame: (query: string) => Effect.Effect<void>;
  readonly frameScale: Effect.Effect<number>;
  readonly testGlobals: Effect.Effect<{ readonly timescale?: number; readonly check?: boolean }>;
  readonly logError: (message: string) => Effect.Effect<void>;
}

export class PageFrameEnv extends Context.Service<PageFrameEnv, PageFrameEnvShape>()("erga/client/PageFrameEnv") {}

export const BrowserPageFrameEnv: Layer.Layer<PageFrameEnv> = Layer.succeed(PageFrameEnv, {
  listenWindow: (type, listener, capture = false) =>
    Effect.sync(() => {
      window.addEventListener(type, listener, capture);
      return () => window.removeEventListener(type, listener, capture);
    }),
  listenDocument: (type, listener) =>
    Effect.sync(() => {
      document.addEventListener(type, listener);
      return () => document.removeEventListener(type, listener);
    }),
  reloadFrame: (query) => Effect.sync(() => window.ergaFrames.reload(query)),
  frameScale: Effect.sync(() => window.ergaFrames.scale()),
  testGlobals: Effect.sync(() => {
    const g = globalThis as { __ergaTimescale?: number; __ergaCheck?: boolean };
    return { timescale: g.__ergaTimescale, check: g.__ergaCheck };
  }),
  logError: (message) => Effect.sync(() => console.error(message)),
});

export interface PageFrameConfig {
  /** The frame now: a load of the page again puts a new one in its place (client/inline/viewer-frames.ts). */
  frame: () => HTMLIFrameElement;
  /** The frame's origin: messages from anywhere else are ignored. */
  origin: string;
  /** The address of the document's files there (with the token that opens them): another of its pages is at its path under it. */
  files: string;
  /** What the page was told last (editor-state.ts decides it): it's told again when it loads again. */
  told: () => Word;
  /** What "edit" says now, with `key`: where the document is, who this tab is, the page and this tab's mark. */
  edit: (key: string) => EditWord;
  /** The viewer shows the page that the editor is on (viewing, a link goes to another: client/viewer/nav.ts). */
  here: () => boolean;
  onKey: (keys: Keys) => void;
  /** A press on the page. */
  onPress: () => void;
  /** The pointer moved over the page, in the viewer's coordinates. */
  onPointer: (x: number, y: number) => void;
  onActivity: (kind: "focus" | "key" | "edit") => void;
  /** The page editor's latest caret/selection context, for the agent and feedback. */
  onContext: (path: string, context: PageContext) => void;
  /** A key pressed in the page, or text typed there with no key (not in a field of the page's own): for a feedback's context. */
  onPressed: (key: Pressed) => void;
  /** A link on the page to another of the document's pages was followed (its path in the document). */
  onOpen: (path: string) => void;
  /** The frame itself navigated to another of the document's pages (erga-nav): true if the editor's current page changed. */
  onNav: (path: string) => boolean;
  /** The frame kept asking to reload in a loop and was stopped (reload-state.ts). */
  onReloadLoop: (reason: string) => void;
  /** A problem the page reported (`base`: the page's folder on its origin, for the names of its files). */
  onProblem: (problem: RawProblem, base: string) => void;
  /** The editor in the page says how far its edits are: on the server, on their way, or not saved (shared/browser/unsaved.ts). */
  onSave: (at: At) => void;
  /** The editor in the page raised an alert, changed it or ended it. */
  onAlert: (event: Extract<AlertEvent, { t: "raise" | "row" | "end" }>) => void;
  /** The editor in the page has files for the document, each at a path it chose; `point`: where in the page's window they were dropped. */
  onUpload: (files: PageUploadFile[], point?: { x: number; y: number }) => void;
  /** A button on a file in the page (cancel, remove, retry, raise). */
  onUploadAct: (path: string, action: string) => void;
  /** The editor in the page needs to know which files are on their way: it is new there and asks, or it was told to edit. */
  onUploadsAsk: () => void;
  /** A page came into the frame: this one again, or another. */
  onLoad: () => void;
  /** The page shows its steps bar (a presentation), at the bottom centre. */
  onSteps: (on: boolean) => void;
}

/**
 * Checks that `frame` is already cross-origin (not still on the shell's initial `about:blank`), then posts `m`.
 * Fails with typed `FrameNotReadyError` instead of a bare `catch {}`.
 */
export const postToFrame = (frame: HTMLIFrameElement, origin: string, m: ToPage): Effect.Effect<void, FrameNotReadyError> =>
  Effect.gen(function* () {
    const win = frame.contentWindow;
    if (!win) return yield* Effect.fail(new FrameNotReadyError({ reason: "no-window" }));
    const crossOrigin = yield* Effect.try({
      try: () => {
        void win.location.href;
        return false;
      },
      catch: () => true,
    }).pipe(Effect.catch(() => Effect.succeed(true)));
    if (!crossOrigin) return yield* Effect.fail(new FrameNotReadyError({ reason: "same-origin" }));
    win.postMessage(m, origin);
  });

export interface PageFrameHandle {
  readonly say: Effect.Effect<void>;
  readonly load: (path: string) => Effect.Effect<void>;
  readonly focus: Effect.Effect<void>;
  readonly signedOut: Effect.Effect<void>;
  readonly setNotes: (px: number) => Effect.Effect<void>;
  readonly setCorners: (left: number, right: number) => Effect.Effect<void>;
  readonly act: (key: string, action: string, row?: string) => Effect.Effect<boolean>;
  readonly uploads: (files: (PageFile & { file?: File })[], landed: string[]) => Effect.Effect<void>;
  readonly uploadsOf: (files: Record<string, Pending>) => Effect.Effect<void>;
  readonly removeUpload: (path: string) => Effect.Effect<void>;
}

/**
 * Scoped Effect 4 shell-to-frame message boundary: acquires all 5 DOM listeners in `Scope`, decodes untrusted iframe
 * messages through `FromPageSchema`, and runs reload-loop checks against Effect `Clock`.
 */
export const mountPageFrameEffect = (c: PageFrameConfig): Effect.Effect<PageFrameHandle, never, Scope.Scope | PageFrameEnv> =>
  Effect.gen(function* () {
    const env = yield* PageFrameEnv;
    const ownerScope = yield* Scope.Scope;
    const active = () => c.told().mode == "edit";

    const notesRef = yield* Ref.make(0);
    const cornersRef = yield* Ref.make<[number, number]>([0, 0]);
    const outRef = yield* Ref.make(false);
    const modRef = yield* Ref.make(false);
    const reloadsRef = yield* Ref.make<ReloadState>(initialReload);
    const inbox = yield* Queue.unbounded<{ readonly frame: HTMLIFrameElement; readonly data: unknown }>();

    const post = (m: ToPage): Effect.Effect<void> =>
      postToFrame(c.frame(), c.origin, m).pipe(Effect.catchTag("FrameNotReadyError", () => Effect.void));

    const say: Effect.Effect<void> = Effect.gen(function* () {
      const told = c.told();
      if (told.mode == "view") {
        yield* post({ type: "erga-mode", mode: "view" } satisfies EditMode);
        return;
      }
      if (told.mode == "standby" && !c.here()) return;
      const { timescale, check } = yield* env.testGlobals;
      const notes = yield* Ref.get(notesRef);
      const corners = yield* Ref.get(cornersRef);
      yield* post({
        type: "erga-mode",
        mode: told.mode,
        ...c.edit(told.key),
        notes,
        corners,
        ...(timescale ? { timescale } : {}),
        ...(check ? { check } : {}),
      } satisfies EditMode);
      if (active()) c.onUploadsAsk();
    });

    const setMod = (on: boolean): Effect.Effect<void> =>
      Effect.gen(function* () {
        const prev = yield* Ref.get(modRef);
        if (on != prev && (active() || !on)) {
          yield* Ref.set(modRef, on);
          yield* post({ type: "erga-mod", on });
        }
      });

    const dispatchMessage = (frame: HTMLIFrameElement, m: FromPage): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (m.type == "erga-hello") {
          c.onLoad();
          if (active()) yield* say;
          if (yield* Ref.get(outRef)) yield* post({ type: "erga-out" });
          return;
        }
        if (m.type == "erga-problem") {
          c.onProblem(m.problem, m.base);
          return;
        }
        if (m.type == "erga-steps") {
          c.onSteps(m.on);
          return;
        }
        if (m.type == "erga-nav") {
          if (c.onNav(m.path)) {
            yield* Ref.update(reloadsRef, (s) => stepReload(s, { type: "reset" }).state);
          }
          if (c.told().mode == "standby") yield* say;
          return;
        }
        if (m.type == "erga-save") {
          c.onSave(m.at as At);
          return;
        }
        if (!active()) return;
        switch (m.type) {
          case "erga-reload": {
            const now = yield* Clock.currentTimeMillis;
            const prev = yield* Ref.get(reloadsRef);
            const next = stepReload(prev, { type: "reload", now });
            yield* Ref.set(reloadsRef, next.state);
            for (const effect of next.effects) {
              if (effect == "reload") yield* env.reloadFrame("?erga-edit");
              else if (effect == "stop") {
                const tries = next.state.phase == "stopped" ? next.state.tries : 0;
                yield* env.logError(
                  `page editor: stopped reload loop on ${c.edit("").path} after ${tries} reloads${m.reason ? ` (${m.reason})` : ""}`
                );
                c.onReloadLoop(m.reason);
                yield* post({ type: "erga-reload-stop" });
              } else {
                yield* post({ type: "erga-reload-stop" });
              }
            }
            return;
          }
          case "erga-key":
            c.onKey(m.keys);
            return;
          case "erga-press":
            c.onPress();
            return;
          case "erga-alert": {
            const event = readMessage(m.raw, PAGE_KEY);
            if (event) c.onAlert(event);
            return;
          }
          case "erga-upload":
            c.onUpload(m.files, m.point);
            return;
          case "erga-uploads-ask":
            c.onUploadsAsk();
            return;
          case "erga-upload-act":
            c.onUploadAct(m.path, m.action);
            return;
          case "erga-pointer": {
            if (m.tap) return;
            const r = frame.getBoundingClientRect();
            const zoom = yield* env.frameScale;
            c.onPointer(r.left + m.x * zoom, r.top + m.y * zoom);
            return;
          }
          case "erga-activity":
            c.onActivity(m.kind);
            if (m.keys) c.onPressed(m.keys);
            return;
          case "erga-context":
            c.onContext(m.path, m.context);
            return;
          case "erga-typed":
            c.onPressed({ text: m.text });
            return;
          case "erga-open":
            c.onOpen(m.path);
            return;
        }
      });

    // FIFO message consumer: preserves exact erga-nav -> erga-hello ordering and discards malformed payloads via typed error.
    yield* Effect.forkIn(
      Effect.forever(
        Queue.take(inbox).pipe(
          Effect.flatMap(({ frame, data }) =>
            decodeFromPageEffect(data).pipe(
              Effect.flatMap((m) => dispatchMessage(frame, m)),
              Effect.catchTag("InvalidPageMessage", () => Effect.void)
            )
          )
        )
      ),
      ownerScope
    );

    const modQueue = yield* Queue.unbounded<boolean>();
    yield* Effect.forkIn(Effect.forever(Queue.take(modQueue).pipe(Effect.flatMap(setMod))), ownerScope);

    const modKey = (e: KeyboardEvent) => {
      Queue.offerUnsafe(modQueue, followMod(e));
    };
    const clearMod = () => {
      Queue.offerUnsafe(modQueue, false);
    };

    const acquireWin = <K extends keyof WindowEventMap>(type: K, fn: (ev: WindowEventMap[K]) => void, capture = false) =>
      Effect.acquireRelease(env.listenWindow(type, fn, capture), (off) => Effect.sync(off));

    yield* acquireWin("keydown", modKey, true);
    yield* acquireWin("keyup", modKey, true);
    yield* acquireWin("blur", clearMod);
    yield* Effect.acquireRelease(env.listenDocument("visibilitychange", clearMod), (off) => Effect.sync(off));
    yield* acquireWin("message", (e) => {
      const frame = c.frame();
      if (e.source != frame.contentWindow || e.origin != c.origin) return;
      Queue.offerUnsafe(inbox, { frame, data: e.data });
    });

    yield* Scope.addFinalizer(
      ownerScope,
      Effect.gen(function* () {
        yield* Queue.shutdown(inbox);
        yield* Queue.shutdown(modQueue);
      })
    );

    return {
      say,
      load: (path) =>
        Effect.gen(function* () {
          yield* Ref.update(reloadsRef, (s) => stepReload(s, { type: "reset" }).state);
          c.frame().contentWindow?.location.replace(c.files + path.split("/").map(encodeURIComponent).join("/"));
        }),
      focus: Effect.sync(() => c.frame().focus()),
      signedOut: Effect.gen(function* () {
        yield* Ref.set(outRef, true);
        yield* post({ type: "erga-out" });
      }),
      setNotes: (px) =>
        Effect.gen(function* () {
          if (px == (yield* Ref.get(notesRef))) return;
          yield* Ref.set(notesRef, px);
          if (active()) yield* post({ type: "erga-notes", notes: px });
        }),
      setCorners: (left, right) =>
        Effect.gen(function* () {
          const cur = yield* Ref.get(cornersRef);
          if (left == cur[0] && right == cur[1]) return;
          const next: [number, number] = [left, right];
          yield* Ref.set(cornersRef, next);
          if (active()) yield* post({ type: "erga-corners", corners: next });
        }),
      act: (key, action, row) =>
        Effect.gen(function* () {
          if (!key.startsWith(PAGE_KEY)) return false;
          yield* post({
            type: "erga-alert-act",
            key: key.slice(PAGE_KEY.length),
            action,
            ...(row ? { row } : {}),
          } satisfies AlertAct);
          return true;
        }),
      uploads: (files, landed) => (active() ? post({ type: "erga-uploads", files, landed }) : Effect.void),
      uploadsOf: (files) => (active() ? post({ type: "erga-uploads-of", files }) : Effect.void),
      removeUpload: (path) => post({ type: "erga-upload-remove", path }),
    };
  });

export function mountPageFrame(c: PageFrameConfig) {
  const scope = Effect.runSync(Scope.make());
  const h = Effect.runSync(mountPageFrameEffect(c).pipe(Scope.provide(scope), Effect.provide(BrowserPageFrameEnv)));

  return {
    say: () => Effect.runSync(h.say),
    load: (path: string) => Effect.runSync(h.load(path)),
    focus: () => Effect.runSync(h.focus),
    signedOut: () => Effect.runSync(h.signedOut),
    setNotes: (px: number) => Effect.runSync(h.setNotes(px)),
    setCorners: (left: number, right: number) => Effect.runSync(h.setCorners(left, right)),
    act: (key: string, action: string, row?: string): boolean => Effect.runSync(h.act(key, action, row)),
    uploads: (files: (PageFile & { file?: File })[], landed: string[]) => Effect.runSync(h.uploads(files, landed)),
    uploadsOf: (files: Record<string, Pending>) => Effect.runSync(h.uploadsOf(files)),
    removeUpload: (path: string) => Effect.runSync(h.removeUpload(path)),
    /** Releases the Scope and removes all 5 DOM listeners cleanly. */
    dispose: () => Effect.runFork(Scope.close(scope, Exit.void)),
  };
}

export type PageFrame = ReturnType<typeof mountPageFrame>;
