// The page's own files of Erga's that don't load (its scripts and stylesheets under /_erga/ on this origin: the
// agent's panel, the editor's shell, and the chunks that each preloads): Erga's to recover, as a file of the page's
// frame is (Live.missed, client/live/live.ts). Was silent (Pete's, 2026-12-11: as a release rolled out, the agent's
// panel took no dropped file until he loaded the tab again). Watched from the head, before any of them can fail; live.js
// comes last, so each waits for it in its queue.

import { reloadToRetry } from "../common/module-retry";
import { live } from "../live/client";

export default function ownFiles(): void {
  addEventListener(
    "error",
    (e) => {
      const el = e.target as Element | null;
      const url = el?.tagName == "SCRIPT" ? (el as HTMLScriptElement).src : el?.tagName == "LINK" ? (el as HTMLLinkElement).href : "";
      const own = url.startsWith(location.origin + "/_erga/");
      // Live.js is what loads the page again for a file that didn't load. When it didn't load itself (it, or a chunk it
      // shares with the viewer's script: twice on 2026-12-11, on a connection the network broke), nothing else would:
      // the page loads again by itself, a few times (client/common/module-retry.ts). Offline, it would not load either.
      if (own && /^\/_erga\/live-[^/]*\.js$/.test(url.slice(location.origin.length))) {
        if (navigator.onLine) reloadToRetry("live");
      } else if (own) live((l) => l.missed(`this page's editor file ${url} didn't load`, url));
    },
    true
  );
}
