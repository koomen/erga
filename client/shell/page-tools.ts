// The agent's asks to Erga's page tools in the page (page-runtime/tools/tools.ts, which the page's first script loads):
// the live page's tools. What the page sends back goes to the agent as data: the page itself could have sent it.
//
// Prototype branch (`effect-client-prototype`): uses Effect 4 `Scope` (cleaning up the `message` listener),
// `Deferred` + `Effect.timeoutOption` (replacing manual `setTimeout`/`clearTimeout`), and `decodeFromPageEffect`.

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import { decodeFromPageEffect } from "../../contracts/page/messages";
import type { LiveRequest, LiveResult } from "../../shared/live-page";

export interface PageToolsEnvShape {
  readonly listenMessage: (fn: (e: MessageEvent) => void) => Effect.Effect<() => void>;
}

export class PageToolsEnv extends Context.Service<PageToolsEnv, PageToolsEnvShape>()("erga/client/PageToolsEnv") {}

export const BrowserPageToolsEnv: Layer.Layer<PageToolsEnv> = Layer.succeed(PageToolsEnv, {
  listenMessage: (fn) =>
    Effect.sync(() => {
      window.addEventListener("message", fn);
      return () => window.removeEventListener("message", fn);
    }),
});

export interface PageToolsHandle {
  readonly live: (req: LiveRequest, wait: number) => Effect.Effect<LiveResult>;
}

export const makePageTools = (
  frame: () => HTMLIFrameElement,
  origin: string
): Effect.Effect<PageToolsHandle, never, Scope.Scope | PageToolsEnv> =>
  Effect.gen(function* () {
    const env = yield* PageToolsEnv;
    const nextIdRef = yield* Ref.make(1);
    const waiting = new Map<number, Deferred.Deferred<unknown>>();

    yield* Effect.acquireRelease(
      env.listenMessage((e) => {
        if (e.source != frame().contentWindow || e.origin != origin) return;
        const decoded = Effect.runSync(
          decodeFromPageEffect(e.data).pipe(Effect.catchTag("InvalidPageMessage", () => Effect.succeed(null)))
        );
        if (decoded?.type != "erga-lived") return;
        const wait = waiting.get(decoded.id);
        if (wait) {
          waiting.delete(decoded.id);
          Effect.runSync(Deferred.succeed(wait, decoded.result));
        }
      }),
      (off) =>
        Effect.sync(off).pipe(
          Effect.andThen(
            Effect.forEach(
              [...waiting.entries()],
              ([id, d]) => {
                waiting.delete(id);
                return Deferred.succeed(d, null);
              },
              { discard: true }
            )
          )
        )
    );

    const ask = (m: Record<string, unknown>, waitMs: number): Effect.Effect<unknown> =>
      Effect.gen(function* () {
        const id = yield* Ref.getAndUpdate(nextIdRef, (n) => n + 1);
        const wait = yield* Deferred.make<unknown>();
        waiting.set(id, wait);
        frame().contentWindow?.postMessage({ ...m, id }, origin);
        return yield* Deferred.await(wait).pipe(
          Effect.timeoutOption(Duration.millis(waitMs)),
          Effect.map(Option.getOrNull),
          Effect.ensuring(Effect.sync(() => void waiting.delete(id)))
        );
      });

    return {
      live: (req, wait) =>
        Effect.gen(function* () {
          const el = frame();
          const attrs = { sandbox: el.getAttribute("sandbox"), allow: el.getAttribute("allow") };
          const r = (yield* ask({ type: "erga-live", req, frame: attrs }, wait)) as LiveResult | null;
          // (The page could have sent anything: it goes to the agent as data, cut to size by the host.)
          return r && typeof r == "object" ? r : { error: "The page didn't answer in time." };
        }),
    };
  });

export class PageTools {
  private readonly scope: Scope.Closeable;
  private readonly handle: PageToolsHandle;

  /** `origin`: the frame's (the document's pages origin); a message from anywhere else is not the page's. */
  constructor(frame: () => HTMLIFrameElement, origin: string) {
    this.scope = Effect.runSync(Scope.make());
    this.handle = Effect.runSync(makePageTools(frame, origin).pipe(Scope.provide(this.scope), Effect.provide(BrowserPageToolsEnv)));
  }

  /** The agent's request to the live page (shared/live-page.ts): the page answers from its logs, or acts. */
  live(req: LiveRequest, wait: number): Promise<LiveResult> {
    return Effect.runPromise(this.handle.live(req, wait));
  }

  /** Releases the Scope and removes the message listener cleanly. */
  dispose(): void {
    Effect.runFork(Scope.close(this.scope, Exit.void));
  }
}
