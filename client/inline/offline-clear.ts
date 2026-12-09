// The page at /erga-clear on a document's pages origin (server/pages/worker.ts): it deletes what this origin keeps for
// offline (the replicas, the worker's copy, the worker), then tells the page that framed it (sign-out:
// client/inline/sign-out.ts). It deletes only, and reads nothing.

import { clearOffline } from "../../shared/browser/offline";

export default function offlineClear(appOrigin = "", localPort = ""): void {
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: "erga-pf-clear" });
  } catch {}
  const anc = !appOrigin && location.ancestorOrigins?.[0];
  const ref = !appOrigin && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.exec(anc || document.referrer);
  const target = appOrigin || (ref ? `http://${ref[1]}${ref[2] ?? ""}` : `http://localhost${localPort}`);
  void clearOffline().then(() => parent.postMessage({ type: "erga-cleared" }, target));
}
