// Parent-fetch frame port recovery (parent_fetch_frames): answers service-worker port asks when the browser stopped the
// SW and wiped its port, registers this client's own port proactively for multi-tab isolation, and hands incoming
// MessagePorts from the shell to the pages-origin service worker.

export function watchParentFetchPort(tell: (m: unknown) => void): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (ev) => {
    if (ev.data?.type == "erga-pf-need-port") tell({ type: "erga-pf-ready" });
  });
  navigator.serviceWorker.startMessages?.();
  if (navigator.serviceWorker.controller) tell({ type: "erga-pf-ready" });
}

export function handPortToWorker(port: MessagePort): void {
  if (!("serviceWorker" in navigator)) return;
  const sw = navigator.serviceWorker.controller;
  if (sw) sw.postMessage({ type: "erga-pf-port" }, [port]);
  else void navigator.serviceWorker.ready.then((r) => r.active?.postMessage({ type: "erga-pf-port" }, [port]));
}
