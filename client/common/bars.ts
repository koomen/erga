// The glass bars' buttons (server/pages/bars.ts), on a document's page (client/viewer/viewer.ts), on a published site
// (client/inline/site-controls.ts) and on the app's own pages (client/inline/page-bars.ts): a document's breadcrumbs' room
// (quick.ts) with More (more.ts), and Connect an agent (connect-dialog.ts). `root`: the page, or a published site's shadow root; `on`:
// the body or published site's controls' host.

import { mountConnectDialog } from "./connect-dialog";
import { mountMore } from "./more";
import { mountQuick } from "./quick";

export function mountBars(root: Document | ShadowRoot, on: HTMLElement) {
  const bar = root.querySelector<HTMLElement>(".erga-view-buttons")!;
  // (Breadcrumbs only on a document's page, and none for an agent's view.)
  const nav = root.querySelector<HTMLElement>(".erga-crumbs");
  if (nav) {
    mountQuick({ nav, bar, on });
    mountMore(root, bar);
  }
  // (Every page has it.)
  const share = bar.querySelector<HTMLElement>(".erga-agent-share");
  const acc = root.querySelector<HTMLElement>(".erga-account");
  if (share)
    mountConnectDialog({
      button: share,
      root,
      address: () => document.querySelector<HTMLMetaElement>('meta[name="erga-address"]')?.content ?? location.pathname,
      tokens: acc?.dataset.ergaAccount == "in",
      pastedTokens: acc?.dataset.ergaPastedTokens != "0",
      ...(acc?.dataset.ergaBridgeInstall ? { bridgeInstall: acc.dataset.ergaBridgeInstall } : {}),
    });
}
