// Parent-fetch frame port recovery (parent_fetch_frames): answers service-worker port asks when the browser stopped the
// SW or deployed a new SW version (controllerchange), registers this client's own port proactively for multi-tab
// isolation, and hands incoming MessagePorts from the shell to the active pages-origin service worker.

export function watchParentFetchPort(tell: (m: unknown) => void): void {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  let lastAsk = 0;
  const ask = () => {
    const now = Date.now();
    if (now - lastAsk < 150) return;
    lastAsk = now;
    tell({ type: "erga-pf-ready" });
  };
  sw.addEventListener("message", (ev) => {
    if (ev.data?.type == "erga-pf-need-port") ask();
  });
  // During a deploy, the new SW calls skipWaiting() + clients.claim(), firing controllerchange on open frames:
  // proactively re-handshake a fresh port from the shell so the new SW can serve requests with zero interruption.
  sw.addEventListener("controllerchange", () => {
    lastAsk = 0;
    ask();
  });
  sw.startMessages?.();
  if (sw.controller) ask();
}

export function handPortToWorker(port: MessagePort): void {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  const ctrl = sw.controller;
  if (ctrl) ctrl.postMessage({ type: "erga-pf-port" }, [port]);
  else void sw.ready.then((r) => r.active?.postMessage({ type: "erga-pf-port" }, [port]));
}
