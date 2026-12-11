// What a tab shows of its document's re-renders, recorded from outside Erga's code: each new document in the tab or
// in one of its frames (a load, a reload, a swap), each large DOM replacement in the document's page, the shell's
// erga-reload reasons (only to explain, never to judge), the line the shell shows at the page's foot ("Erga was
// updated"), and per step the painted frames with no document (a blank
// flash) and the page's scroll. Installed in every frame of the browser context before any of Erga's scripts runs.

import type { BrowserContext, Page } from "playwright-core";
import type { Seen } from "./law.ts";

/** Element removals in the page within one batch at or above this count are a "swap" in place (a patch of a few blocks is not). */
export const SWAP_NODES = 40;

/** Runs in every frame as it starts (no closure: it is serialised). */
function install(swapNodes: number) {
  const note = (e: object) => (window as any).__rrNote?.(JSON.stringify({ ...e, t: Date.now() }));
  const top = window.top === window;
  const at = () => location.pathname + location.search;
  const kind = () => (top ? "shell" : /^\/(_erga\/|erga-loader|erga-clear)/.test(location.pathname) ? "aux" : "page");
  // (The navigation entry is there once the document has started; the page's own path then too.)
  const started = () => {
    const nav = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type ?? "?";
    const script = (window as any).__widget;
    note({
      e: "load",
      where: kind(),
      nav,
      path: at(),
      keep: /[?&]erga-keep=/.test(location.search),
      ...(typeof script == "number" ? { script } : {}),
    });
  };
  if (document.readyState == "loading") document.addEventListener("DOMContentLoaded", started, { once: true });
  else started();
  if (top) {
    addEventListener("message", (m) => {
      if (m.data?.type == "erga-reload") note({ e: "said", reason: String(m.data.reason ?? "") });
    });
    new MutationObserver((list) => {
      for (const r of list)
        for (const n of r.addedNodes)
          if ((n as Element).classList?.contains("erga-live-note")) note({ e: "note", text: n.textContent ?? "" });
    }).observe(document, { childList: true, subtree: true });
    // The person leaves the tab and comes back (headless Chromium never hides a tab: the driver says so, as the
    // browser would, with the document's visibility and its event).
    // (Kept in the tab across its reloads, as the browser keeps a hidden tab hidden.)
    let hidden = sessionStorage.getItem("rr:hidden") == "1";
    Object.defineProperty(document, "visibilityState", { get: () => (hidden ? "hidden" : "visible"), configurable: true });
    Object.defineProperty(document, "hidden", { get: () => hidden, configurable: true });
    (window as any).__rrHide = (h: boolean) => {
      hidden = h;
      sessionStorage.setItem("rr:hidden", h ? "1" : "");
      document.dispatchEvent(new Event("visibilitychange"));
    };
    return;
  }
  if (kind() != "page") return;
  // Large removals of the page's own elements (not Erga's: erga-* and [data-erga]), batched by 100 ms.
  let removed = 0,
    timer = 0;
  const own = (n: Node) => n.nodeType == 1 && !/^erga-/i.test((n as Element).localName) && !(n as Element).hasAttribute?.("data-erga");
  new MutationObserver((list) => {
    if (!document.body) return;
    for (const r of list) for (const n of r.removedNodes) if (own(n)) removed += 1 + (n as Element).getElementsByTagName("*").length;
    if (removed && !timer)
      timer = window.setTimeout(() => {
        if (removed >= swapNodes) note({ e: "nodes", where: "page", removed, path: at() });
        removed = 0;
        timer = 0;
      }, 100);
  }).observe(document, { childList: true, subtree: true });
}

export type Raw = Seen & { frame?: string };

/** Records into `into` from now on, for every page of `context`. */
export async function record(context: BrowserContext, into: Raw[]) {
  await context.exposeBinding("__rrNote", ({ frame }, s: string) => {
    into.push({ ...(JSON.parse(s) as Seen), frame: frame?.url().slice(0, 120) });
  });
  await context.addInitScript(install, SWAP_NODES);
}

/**
 * Runs `act` while the tab paints, and counts the painted frames whose document area (the #frame's box below Erga's
 * bar) is one flat colour: no document shown. `decoder`: a blank page of another context, where the frames are decoded
 * (the tab itself may be loading). Returns the count and the first blank frame (a JPEG, base64) as evidence.
 */
export async function blanks(
  page: Page,
  decoder: Page,
  act: () => Promise<void>
): Promise<{ blank: number; frames: number; first?: string }> {
  const box = await page
    .evaluate(() => {
      const r = document.getElementById("frame")?.getBoundingClientRect();
      return r ? { l: r.left, t: Math.max(r.top, 0) + 64, r: r.right, b: Math.min(r.bottom, innerHeight) - 40, w: innerWidth } : null;
    })
    .catch(() => null);
  const cdp = await page.context().newCDPSession(page);
  const frames: string[] = [];
  cdp.on("Page.screencastFrame", (f) => {
    frames.push(f.data);
    cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: 550, everyNthFrame: 1 });
  try {
    await act();
  } finally {
    await cdp.send("Page.stopScreencast").catch(() => {});
    await cdp.detach().catch(() => {});
  }
  if (!box || !frames.length) return { blank: 0, frames: frames.length };
  const flat = await decoder.evaluate(
    async ({ frames, box }) => {
      const out: boolean[] = [];
      for (const b64 of frames) {
        const img = new Image();
        img.src = `data:image/jpeg;base64,${b64}`;
        await img.decode();
        const c = new OffscreenCanvas(img.width, img.height);
        const g = c.getContext("2d", { willReadFrequently: true })!;
        g.drawImage(img, 0, 0);
        const k = img.width / box.w;
        const x0 = Math.round(box.l * k),
          x1 = Math.round(box.r * k),
          y0 = Math.round(box.t * k),
          y1 = Math.round(box.b * k);
        if (x1 - x0 < 10 || y1 - y0 < 10) {
          out.push(false);
          continue;
        }
        const d = g.getImageData(x0, y0, x1 - x0, y1 - y0).data;
        const tones = new Map<number, number>();
        let n = 0;
        for (let i = 0; i < d.length; i += 8) {
          const tone = (d[i] >> 4) | ((d[i + 1] >> 4) << 4) | ((d[i + 2] >> 4) << 8);
          tones.set(tone, (tones.get(tone) ?? 0) + 1);
          n++;
        }
        out.push(Math.max(...tones.values()) / n > 0.995);
      }
      return out;
    },
    { frames, box }
  );
  const i = flat.indexOf(true);
  return { blank: flat.filter(Boolean).length, frames: frames.length, ...(i >= 0 ? { first: frames[i] } : {}) };
}

/** The document's page: the frame in the tab's #frame (not a hidden one loading under it, nor the agent's). */
export async function docPage(page: Page) {
  for (const f of page.mainFrame().childFrames()) {
    const el = await f.frameElement().catch(() => null);
    if (el && (await el.evaluate((e) => (e as Element).id == "frame").catch(() => false))) return f;
  }
  return null;
}

/** The document page's scroll and the text at the top of the window: what a person sees as "where I was". */
export async function place(page: Page): Promise<{ y: number; top: string; shown: string[] } | null> {
  const f = await docPage(page);
  return (
    (await f
      ?.evaluate(() => {
        let el: Element | null | undefined = null;
        for (let y = 100; y < 300 && !el; y += 10) el = document.elementFromPoint(innerWidth / 2, y)?.closest("p, h1");
        const head = (e: Element | null | undefined) => (e?.textContent ?? "").trim().slice(0, 14);
        // (Every paragraph in the window: a zoom keeps the place when the one at the top is still in view.)
        const shown = [...document.querySelectorAll("main p, main h1")]
          .filter((p) => {
            const r = p.getBoundingClientRect();
            return r.bottom > 0 && r.top < innerHeight;
          })
          .map(head);
        return { y: Math.round(scrollY), top: head(el), shown };
      })
      .catch(() => null)) ?? null
  );
}
