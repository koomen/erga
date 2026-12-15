// Every socket that a page of the tab opens, in each frame, as window.__sockets: to close them as a lost connection
// does (shell/offline.e2e.ts), or one of them (agent/panel.ts). tests/e2e/look.ts has the same, for its step offline.
import type { Page } from "playwright-core";

export const watchSockets = (page: Page) =>
  page.addInitScript(() => {
    const sockets: WebSocket[] = ((window as unknown as { __sockets: WebSocket[] }).__sockets = []);
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    } as typeof WebSocket;
  });
