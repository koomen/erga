// The server's browser, for view_page (worker/render.ts): Cloudflare Browser Rendering (the BROWSER binding) on a
// deployed server; on celld, a headless Chrome on the same machine (ERGA_CHROME, deploy/hosts/aws/machine.ts); in local
// development, a headless Chrome the dev server starts on this computer (dev/browser.ts). The two Chromes are behind
// the same interface as Cloudflare's. Its session stays open between renders (keep_alive), so a render after the first is fast.

import * as Effect from "effect/Effect";
import { connect, launch, sessions, type Browser, type BrowserBinding, type Page } from "./cdp";
import { step, type Hold, type HoldEvent } from "./browser-hold";

/** How long Cloudflare keeps a browser session with no activity, in ms (its most). */
const KEEP_ALIVE = 600_000;
/** The longest a browser may take to close a page before we move on. */
const CLOSE_MS = 5_000;

/** Reuses an idle browser session or launches a fresh one (kept alive for KEEP_ALIVE). */
export async function openBrowser(binding: BrowserBinding): Promise<{ browser: Browser; how: "connected" | "launched" }> {
  const idle = (await sessions(binding).catch(() => [])).find((s) => !s.connectionId);
  if (idle) {
    const browser = await connect(binding, idle.sessionId).catch(() => null);
    if (browser) return { browser, how: "connected" };
  }
  return { browser: await launch(binding, KEEP_ALIVE), how: "launched" };
}

/** Closes a page; moves on after CLOSE_MS without an answer. */
export const closed = (page: Page) =>
  Effect.runPromise(Effect.tryPromise(() => page.close()).pipe(Effect.ignore, Effect.timeoutOption(CLOSE_MS)));

/** The browser binding, from the Worker's bindings (worker/env.ts): Cloudflare's, the machine's Chrome or the dev server's; null where there's none. */
export function browserBinding(env: {
  BROWSER?: BrowserBinding;
  ERGA_CHROME?: string;
  ERGA_DEV_ORIGIN?: string;
  ERGA_LINK_SECRET?: string;
}): BrowserBinding | null {
  if (env.BROWSER) return env.BROWSER;
  if (env.ERGA_CHROME) return chrome(() => machineChrome(env.ERGA_CHROME!));
  if (env.ERGA_DEV_ORIGIN && env.ERGA_LINK_SECRET) return chrome(() => devChrome(env.ERGA_DEV_ORIGIN!, env.ERGA_LINK_SECRET!));
  return null;
}

/** A Chrome that runs already, at its DevTools address (http://127.0.0.1:9222): its browser's WebSocket address. */
async function machineChrome(address: string): Promise<string> {
  const r = await fetch(`${address}/json/version`);
  if (!r.ok) throw new Error(`the machine's Chrome didn't answer: ${r.status}`);
  return ((await r.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl;
}

/** The dev server's Chrome: the dev server starts it the first time it's asked (POST /__erga/browser). */
async function devChrome(origin: string, secret: string): Promise<string> {
  const r = await fetch(`${origin}/__erga/browser?link=${encodeURIComponent(secret)}`, { method: "POST" });
  if (!r.ok) throw new Error(`the dev server's browser didn't start: ${await r.text()}`);
  return ((await r.json()) as { ws: string }).ws;
}

/**
 * A Chrome of our own as a browser binding: the few calls of Cloudflare's that worker/cdp.ts makes. The session is
 * the one Chrome; `devtools` gives its browser's WebSocket address (ws://...).
 */
function chrome(devtools: () => Promise<string>): BrowserBinding {
  return {
    fetch: async (input, init) => {
      const url = new URL(input);
      if (url.pathname == "/v1/devtools/browser" && init?.method == "POST") return Response.json({ sessionId: "local" });
      // (Chrome takes any number of connections: there is never one to share.)
      if (url.pathname == "/v1/sessions") return Response.json({ sessions: [] });
      if (url.pathname.startsWith("/v1/devtools/browser/"))
        return fetch((await devtools()).replace(/^ws:/, "http:"), { headers: { Upgrade: "websocket" } });
      return new Response("Not found", { status: 404 });
    },
  };
}

/** How long a Durable Object keeps its connection after its last render: a burst of renders reuses it, then the session is free for others. */
const HOLD_MS = 30_000;

/**
 * One Durable Object's browser: a connection to a session, kept HOLD_MS after the last render in flight (the machine in
 * worker/browser-hold.ts). (A connection belongs to the object that opened it: another object in the same isolate
 * can't use it.) `use` answers a browser to render in, and how it came: this object's, still connected; a session
 * another left idle; or a new session, kept alive by Cloudflare for KEEP_ALIVE after its last use. Each `use` has
 * one `done`, whatever the render did.
 */
export function browsers(binding: BrowserBinding) {
  let state: Hold<Browser> = { at: "none", n: 0 };
  /** The connection on its way, while `starting`. */
  let starting: Promise<{ browser: Browser; how: "connected" | "launched" }> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Each connection's browser contexts, one for each person: their storage apart, their cache kept between renders. */
  const contexts = new WeakMap<Browser, Map<string, Promise<string>>>();
  const fire = (e: HoldEvent<Browser>) => {
    const [next, effects] = step(state, e);
    state = next;
    for (const f of effects)
      if (f.do == "start") {
        starting = openBrowser(binding);
        starting.then(
          (s) => fire({ type: "started", browser: s.browser }),
          () => fire({ type: "failed" })
        );
      } else if (f.do == "arm") timer = setTimeout(() => fire({ type: "timer" }), HOLD_MS);
      else if (f.do == "disarm") clearTimeout(timer);
      else f.browser.disconnect();
  };
  return {
    use(): Promise<{ browser: Browser; how: "reused" | "connected" | "launched" }> {
      const kept = state.at == "in use" || state.at == "held" ? state.browser : null;
      fire({ type: "use", alive: !!kept?.connected });
      return state.at == "in use" ? Promise.resolve({ browser: state.browser, how: "reused" }) : starting!;
    },
    /**
     * The person's browser context on this connection (made the first time): what a page keeps there (its storage)
     * is apart from anyone else's, and other sites' files that a render loaded stay for the next. It goes with the
     * connection (disposeOnDetach).
     */
    context(browser: Browser, person: string): Promise<string> {
      let mine = contexts.get(browser);
      if (!mine) contexts.set(browser, (mine = new Map()));
      let id = mine.get(person);
      if (!id) {
        const made = browser.newContext();
        made.catch(() => mine.delete(person));
        mine.set(person, (id = made));
      }
      return id;
    },
    /** A render is done: the connection goes HOLD_MS after the last render in flight (the session stays, for the next to connect to). */
    done: () => fire({ type: "done" }),
  };
}
