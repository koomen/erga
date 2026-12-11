// The other scripts' side of live.ts (open pages across a redeploy): what
// they tell it, and when. live.js may load after them, or not at all (a
// page the Worker didn't make, a test's page), so each call waits for it in
// a queue it takes on as it starts.

import { ms } from "../../shared/browser/timescale";

export type ConnectionState = "up" | "down" | "gone";

export interface Live {
  /**
   * Keeps `save()`'s answer for the reloaded page (restore.ts reads it back, by name). `everyReload`: for a reload by hand
   * too (the page saves it as it goes), not only for a new release; a function: asked as the page goes. A reload by hand
   * that keeps anything keeps the page's fields and scroll too: a page whose fields show the server's state (an admin
   * page) asks for none.
   */
  keep(name: string, save: () => unknown, opts?: { everyReload?: boolean | (() => boolean) }): void;
  /** Not now: a reason the page can't reload at this moment (a drag, an IME composition), or null. */
  hold(why: () => string | null): void;
  /** Before a reload: resolves once what the page has is safe on the server (false: not yet, try again later). */
  flush(fn: () => Promise<boolean>): void;
  /** The person used the page in a way the top window can't hear (keys in a frame). */
  activity(): void;
  /**
   * A live connection (a WebSocket, an event stream) is up, down (it comes back by itself), or gone (it never comes
   * back: its document was deleted); null: its page left. `note`: what the corner says while it's down (else
   * "Reconnecting…"), or gone (at once); null: it says nothing while it's down.
   */
  connection(name: string, state: ConnectionState | null, note?: string | null): void;
  /** Asks the server whether this page's code is still current (a request failed oddly, a connection came back). */
  check(why: string): void;
  /**
   * One of the editor's files didn't load: the server may be on another release (the release before's files are gone,
   * or it rolls out a new one), or the browser is offline. Asks the server now and again later; the page reloads for
   * another release in an answer. On its own release, MISS_MS or more after, it asks for the file (at `url`) again,
   * and reloads at a quiet moment when it comes. Never with no answer (offline). A file of Erga's is never the page's
   * problem: nothing shows.
   */
  missed(why: string, url: string): void;
  /**
   * The page says that one of the editor's files (at `url`) didn't load in it: true or not, as a document's own script
   * can say it of any file (as it could ask for it itself). The tab asks for the file: an answer that it isn't there
   * (404, 410) is a miss the tab saw (`missed`); else (the file, no answer, any other answer) the page's word only asks
   * the server, as a failed request does, and never reloads the tab on its own release (oracle-layout, 2026-12-11: a
   * document's script said so of a present file after each load, or once the browser was offline, and every reader's
   * tab loaded again).
   */
  pageMissed(why: string, url: string): void;
  /**
   * `fn` runs when the server says that this browser is signed out (a 401 to a page made for someone signed in), one
   * time; at once if it said so before. From then on the page says "Sign in", and nothing asks the server again by
   * itself: each owner of a loop stops it here.
   */
  signedOut(fn: () => void): void;
}

declare global {
  interface Window {
    ergaLive?: Live;
    ergaLiveQueue?: ((l: Live) => void)[];
  }
}

/** Runs `fn` with live.ts, now or once it's loaded. */
export function live(fn: (l: Live) => void): void {
  if (window.ergaLive) fn(window.ergaLive);
  else (window.ergaLiveQueue ??= []).push(fn);
}

/**
 * A script of Erga's that an `import()` couldn't load (`e`, its error): a missed file, at the address the error names
 * (Chrome's and Firefox's say it); else, as any failed request, the server is asked.
 */
export function importMissed(why: string, e: unknown): void {
  const url = /https?:\/\/\S+/.exec(e instanceof Error ? e.message : String(e))?.[0];
  live((l) => (url ? l.missed(why, url) : l.check("a request failed")));
}

/** The delay before attempt `n` (from 0) to reconnect: 0.5 s, doubling to 10 s, with jitter, so a restarted server isn't hit by every tab at once. */
export const backoff = (n: number) => ms(Math.min(10_000, 500 * 2 ** n) * (0.75 + Math.random() * 0.5));

/** A failure that is worth trying again after a while: no answer, or a gateway's (502, 503, 504) while a server restarts. */
export const transient = (r: Response | Error) =>
  r instanceof Response ? r.status == 502 || r.status == 503 || r.status == 504 : r.name != "AbortError";
