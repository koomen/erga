// Parent-fetch frame port recovery: answers service-worker port asks when the browser stopped the service worker mid-session.
// SW or deployed a new SW version (controllerchange), registers this client's own port proactively for multi-tab
// isolation, and hands incoming MessagePorts from the shell to the active pages-origin service worker.

/**
 * What the page asks the viewer for, by a number: the worker asks the page again each 2.5 s while a file of the page's
 * waits for a port (client/inline/parent-fetch-sw.ts), and the viewer answers an ask one time, however often it hears
 * it (client/inline/viewer-frames.ts). A new ask: once a port came, and when a new worker took over.
 */
let asking = Math.floor(Math.random() * 1e12);

export function watchParentFetchPort(tell: (m: unknown) => void): void {
  const sw = navigator.serviceWorker;
  if (!sw) return;
  let lastAsk = 0;
  const ask = () => {
    const now = Date.now();
    if (now - lastAsk < 150) return;
    lastAsk = now;
    tell({ type: "erga-pf-ready", ask: asking });
  };
  sw.addEventListener("message", (ev) => {
    if (ev.data?.type == "erga-pf-need-port") ask();
  });
  // During a deploy, the new SW calls skipWaiting() + clients.claim(), firing controllerchange on open frames:
  // proactively re-handshake a fresh port from the shell so the new SW can serve requests with zero interruption.
  sw.addEventListener("controllerchange", () => {
    lastAsk = 0;
    asking++;
    ask();
  });
  sw.startMessages?.();
}

export function handPortToWorker(port: MessagePort): void {
  asking++;
  const sw = navigator.serviceWorker;
  if (!sw) return;
  const ctrl = sw.controller;
  if (ctrl) ctrl.postMessage({ type: "erga-pf-port" }, [port]);
  else void sw.ready.then((r) => r.active?.postMessage({ type: "erga-pf-port" }, [port]));
}
