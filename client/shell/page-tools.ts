// The agent's asks to Erga's page tools in the page (page-runtime/tools/tools.ts, which the page's first script loads):
// the live page's tools. What the page sends back goes to the agent as data: the page itself could have sent it.

import { decodeFromPage } from "../../contracts/page/messages";
import type { LiveRequest, LiveResult } from "../../shared/live-page";

export class PageTools {
  private nextId = 1;
  private waiting = new Map<number, (result: unknown) => void>();
  private ac = new AbortController();

  /** `origin`: the frame's (the document's pages origin); a message from anywhere else is not the page's. */
  constructor(
    private readonly frame: () => HTMLIFrameElement,
    private readonly origin: string
  ) {
    window.addEventListener(
      "message",
      (e) => {
        if (e.source != frame().contentWindow || e.origin != origin) return;
        const m = decodeFromPage(e.data);
        if (m?.type != "erga-lived") return;
        this.waiting.get(m.id)?.(m.result);
        this.waiting.delete(m.id);
      },
      { signal: this.ac.signal }
    );
  }

  /** Removes the window message listener and settles any pending page requests. */
  dispose(): void {
    this.ac.abort();
    for (const done of [...this.waiting.values()]) done(null);
    this.waiting.clear();
  }

  private ask(m: Record<string, unknown>, wait: number): Promise<unknown> {
    if (this.ac.signal.aborted) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve(null);
      }, wait);
      this.waiting.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.frame().contentWindow?.postMessage({ ...m, id }, this.origin);
    });
  }

  /** The agent's request to the live page (shared/live-page.ts): the page answers from its logs, or acts. */
  async live(req: LiveRequest, wait: number): Promise<LiveResult> {
    const frame = { sandbox: this.frame().getAttribute("sandbox"), allow: this.frame().getAttribute("allow") };
    const r = (await this.ask({ type: "erga-live", req, frame }, wait)) as LiveResult | null;
    // (The page could have sent anything: it goes to the agent as data, cut to size by the host.)
    return r && typeof r == "object" ? r : { error: "The page didn't answer in time." };
  }
}
