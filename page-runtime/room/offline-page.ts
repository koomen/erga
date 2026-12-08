// Keeps the edited page's HTML snapshot in the app-origin OFFLINE_CACHE (shared/browser/offline.ts, keepParentFetchPage)
// so an offline reload opens the replica's latest edited text without a pages-origin cache or server round-trip.

/**
 * Posts the edited text to the app-origin shell (`erga-keep-page`), which rebuilds the HTML with its cached server head
 * and stores it in the app-origin OFFLINE_CACHE.
 */
export function keepPageViaShell(shell: string, path: string, text: () => string) {
  let seq = 0,
    last = "",
    going: Promise<void> | null = null,
    again = false;
  const waits = new Map<number, () => void>();
  window.addEventListener("message", (e: MessageEvent) => {
    if (e.source != window.parent || e.origin != shell) return;
    if (e.data?.type == "erga-keep-page-done" && typeof e.data.id == "number") {
      const done = waits.get(e.data.id);
      if (done) {
        waits.delete(e.data.id);
        done();
      }
    }
  });
  const put = () => {
    const t = text();
    if (!t || t == last || t.length > 2_000_000) return Promise.resolve();
    last = t;
    const id = ++seq;
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        waits.delete(id);
        resolve();
      };
      const timer = setTimeout(done, 3000);
      waits.set(id, done);
      try {
        window.parent?.postMessage({ type: "erga-keep-page", id, path, text: t }, shell);
      } catch {
        last = "";
        done();
      }
    });
  };
  const changed = (): Promise<void> => {
    if (going) {
      again = true;
      return going;
    }
    going = (async () => {
      do {
        again = false;
        await put();
      } while (again);
      going = null;
    })();
    return going;
  };
  return { changed, now: changed };
}
