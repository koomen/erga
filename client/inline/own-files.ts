// The page's own files of Erga's that don't load (its scripts and stylesheets under /_erga/ on this origin: the
// agent's panel, the editor's shell, and the chunks that each preloads): Erga's to recover, as a file of the page's
// frame is (Live.missed, client/live/live.ts). Was silent (Pete's, 2026-12-11: as a release rolled out, the agent's
// panel took no dropped file until he loaded the tab again). Watched from the head, before any of them can fail; live.js
// comes last, so each waits for it in its queue.
//
// A page whose own HTML stopped coming is the same as one whose live.js didn't load (the live check "Offline reload" on
// staging, 2026-12-12: net::ERR_QUIC_PROTOCOL_ERROR on the page's own address, and its frame up, its viewer not, and so
// no offline copy): Chromium shows what came and stays "loading" for good, and no module script of it runs. Its HTML is
// sent at once (server/documents/view.ts) and no element of it is near 20 KB, so 8 s with no new element is a cut.

import { reloadToRetry, stallStep, type Stall } from "../common/module-retry";
import { type Live, live } from "../live/client";

export default function ownFiles(): void {
  // The person's last key or pointer, for a load of the page again that waits for a quiet moment (below).
  let lastInput = Number.NEGATIVE_INFINITY;
  const input = () => void (lastInput = Date.now());
  for (const type of ["keydown", "pointerdown", "pointermove", "wheel"]) addEventListener(type, input, true);
  // Live.js can't load the page again: in its place, what the page's scripts tell it that a reload must wait for (what
  // holds the page, what flushes it: the editor's edits, the keys in its frame). The rest is live.js's own, and goes nowhere.
  const withoutLive = () => {
    const holds: (() => string | null)[] = [];
    const flushes: (() => Promise<boolean>)[] = [];
    const none = () => {};
    const standIn: Live = {
      hold: (why) => void holds.push(why),
      flush: (fn) => void flushes.push(fn),
      activity: input,
      keep: none,
      connection: none,
      check: none,
      missed: none,
      pageMissed: none,
      signedOut: none,
    };
    window.ergaLive ??= standIn;
    for (const fn of window.ergaLiveQueue?.splice(0) ?? []) fn(window.ergaLive);
    if (navigator.onLine)
      reloadToRetry("live", {
        idleMs: () => Date.now() - lastInput,
        held: () => holds.some((why) => why() != null),
        flushed: async () => (await Promise.all(flushes.map((fn) => fn().catch(() => false)))).every(Boolean),
      });
  };
  const elements = () => document.getElementsByTagName("*").length;
  let stall: Stall = { count: elements(), since: Date.now() };
  const watch = setInterval(() => {
    const next = stallStep(stall, { at: Date.now(), loading: document.readyState == "loading", count: elements() });
    stall = next.stall;
    if (next.effect != "watch") clearInterval(watch);
    if (next.effect == "cut") withoutLive();
  }, 500);
  addEventListener(
    "error",
    (e) => {
      const el = e.target as Element | null;
      const url = el?.tagName == "SCRIPT" ? (el as HTMLScriptElement).src : el?.tagName == "LINK" ? (el as HTMLLinkElement).href : "";
      const own = url.startsWith(location.origin + "/_erga/");
      // Live.js is what loads the page again for a file that didn't load. When it didn't load itself (it, or a chunk it
      // shares with the viewer's script: twice on 2026-12-11, on a connection the network broke), nothing else would:
      // the page loads again by itself, a few times, at a quiet moment (client/common/module-retry.ts). Offline, it
      // would not load either.
      if (own && /^\/_erga\/live-[^/]*\.js$/.test(url.slice(location.origin.length))) withoutLive();
      else if (own) live((l) => l.missed(`this page's editor file ${url} didn't load`, url));
    },
    true
  );
}
