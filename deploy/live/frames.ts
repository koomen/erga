// Parent-fetch frame live checks (deploy/live/checks.ts): editing and comments with zero edit keys, and offline frame
// reload from the app-origin OFFLINE_CACHE + pages-origin LOADER_CACHE.

import type { BrowserContext, Frame, Page } from "playwright-core";
import type { Person } from "./setup.ts";

export interface FrameCheckOk {
  ok: boolean | null;
  note: string;
}

export interface FrameCheckDeps {
  origin: string;
  stamp: string;
  waitMs: number;
  ada: BrowserContext;
  adaPage: Page;
  fresh: () => Promise<BrowserContext>;
  signIn: (context: BrowserContext, who: Person, next: string) => Promise<{ page: Page; form: boolean }>;
  newDoc: (what: string) => Promise<{ address: string; id: string; marker: string }>;
  tool: <T = Record<string, unknown>>(name: string, args: Record<string, unknown>) => Promise<T>;
  gotoPage: (page: Page, url: string) => Promise<void>;
  docFrame: (page: Page, text: string, ms?: number) => Promise<Frame | null>;
  frameOpens: (page: Page, marker: string) => Promise<FrameCheckOk>;
  describeFrames: (page: Page) => Promise<string>;
  until: <T>(ready: () => T | Promise<T>, ms?: number) => Promise<T | null>;
}

const pass = (note = ""): FrameCheckOk => ({ ok: true, note });
const fail = (note: string): FrameCheckOk => ({ ok: false, note });

/** Real typing saves across reload, a comment adds and resolves via the narrow bridge, with zero edit keys under parent-fetch. */
export async function checkEditComments(c: FrameCheckDeps): Promise<FrameCheckOk> {
  const d = await c.newDoc("edit-comments");
  const page = await c.ada.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  const keyCalls: string[] = [];
  const pagesWs: string[] = [];
  page.on("request", (req) => {
    if (/\/api\/key(\?|$)/.test(req.url())) keyCalls.push(req.url());
  });
  page.on("websocket", (ws) => {
    if (new URL(ws.url()).host != new URL(c.origin).host) pagesWs.push(ws.url());
  });
  try {
    await c.gotoPage(page, `${c.origin}${d.address}?edit`);
    const editorFrame = () =>
      c.until(async () => {
        const f = await c.docFrame(page, d.marker, 2000);
        if (!f) return null;
        return (await f.evaluate(() => !!(window as unknown as { ergaFrame?: { page?: unknown } }).ergaFrame?.page).catch(() => false))
          ? f
          : null;
      }, c.waitMs);
    let frame = await editorFrame();
    if (!frame) return fail(`editor did not boot: ${await c.describeFrames(page)}`);
    const frameOrigin = new URL(frame.url()).origin;
    const typed = ` pf-${Date.now().toString(36)}`;
    await frame.click("#body");
    await page.keyboard.press("End");
    await page.keyboard.type(typed);
    const saved = await c.until(async () => {
      const r = await c.adaPage.request.get(`${c.origin}/d/${d.id}/doc/index.html`).catch(() => null);
      return r?.ok() && (await r.text()).includes(typed) ? true : null;
    }, c.waitMs);
    if (!saved) return fail("typed edit did not persist to document");
    await page.reload({ waitUntil: "domcontentloaded" });
    frame = await editorFrame();
    if (!frame || !(await frame.innerText("#body").catch(() => "")).includes(typed))
      return fail(`typed edit missing after reload: ${await c.describeFrames(page)}`);

    // Select "Ready" inside #body and open a comment with the real shortcut, submit, then resolve it.
    const selected = await frame.evaluate(() => {
      const p = document.getElementById("body");
      const tn = p?.firstChild;
      if (!tn || tn.nodeType != Node.TEXT_NODE) return false;
      const idx = (tn.textContent ?? "").indexOf("Ready");
      if (idx < 0) return false;
      const r = document.createRange();
      r.setStart(tn, idx);
      r.setEnd(tn, idx + 5);
      const s = getSelection();
      s?.removeAllRanges();
      s?.addRange(r);
      return true;
    });
    if (!selected) return fail("could not select text in #body for comment");
    await page.keyboard.press("ControlOrMeta+Alt+m");
    const boxReady = await c.until(
      () =>
        page.evaluate(() => {
          const r = document.querySelector("erga-comment-box")?.shadowRoot;
          const area = r?.querySelector("textarea");
          return !!area && r?.activeElement == area;
        }),
      10_000
    );
    if (!boxReady) return fail("comment box did not open and focus on Ctrl/Cmd+Alt+M");
    const note = `Live comment ${c.stamp}`;
    await page.keyboard.type(note);
    await page.keyboard.press("Enter");
    // Wait for the committed, active thread card (never the optimistic .draft card or an inactive broadcast card)
    // so [data-act=resolve] is guaranteed present once erga-comment-answered has landed in the frame.
    const readyToResolve = await c.until(
      () =>
        frame!.evaluate((want: string) => {
          const cards = [...(document.querySelector("erga-comments")?.shadowRoot?.querySelectorAll(".card.th") ?? [])];
          const card = cards.find(
            (el) =>
              !el.classList.contains("draft") &&
              !!(el as HTMLElement).dataset.thread &&
              (el as HTMLElement).innerText.includes(want) &&
              !!el.querySelector("[data-act=resolve]")
          );
          return card ? (card as HTMLElement).dataset.thread! : null;
        }, note),
      c.waitMs
    );
    if (!readyToResolve) {
      const seen = await frame
        .evaluate(() =>
          [...(document.querySelector("erga-comments")?.shadowRoot?.querySelectorAll(".card.th") ?? [])].map((el) => ({
            cls: el.className,
            thread: (el as HTMLElement).dataset.thread ?? null,
            resolve: !!el.querySelector("[data-act=resolve]"),
            text: (el as HTMLElement).innerText.replace(/\s+/g, " ").trim().slice(0, 80),
          }))
        )
        .catch(() => []);
      return fail(`comment thread did not settle with resolve button in erga-comments: ${JSON.stringify(seen)}`);
    }
    const threads = await c.tool<{ threads?: { id: string }[] }>("comments", { document: d.id });
    if (!threads.threads?.some((t) => t.id == readyToResolve))
      return fail(`comments tool did not return thread ${readyToResolve} after adding`);
    const resolvedClick = await frame.evaluate((id: string) => {
      const btn = document
        .querySelector("erga-comments")
        ?.shadowRoot?.querySelector<HTMLElement>(`.card.th[data-thread="${CSS.escape(id)}"] [data-act=resolve]`);
      if (!btn) return false;
      btn.click();
      return true;
    }, readyToResolve);
    if (!resolvedClick) return fail("resolve button disappeared before click in erga-comments");
    const gone = await c.until(async () => {
      const r = await c.tool<{ threads?: { id: string }[] }>("comments", { document: d.id }).catch(() => null);
      return r && (r.threads?.length ?? 0) == 0 ? true : null;
    }, c.waitMs);
    if (!gone) return fail("comment thread did not resolve");

    const cookies = await c.ada.cookies(frameOrigin);
    if (keyCalls.length || pagesWs.length || cookies.length)
      return fail(`parent-fetch leaked credentials: keyCalls=${keyCalls.length}, pagesWs=${pagesWs.length}, cookies=${cookies.length}`);
    return pass("typed & saved across reload, comment added & resolved (0 /api/key, 0 pages WS, 0 frame cookies)");
  } finally {
    await page.close();
  }
}

/** Reloading a document offline shows its last copy (text, CSS, image) from app OFFLINE_CACHE + pages LOADER_CACHE. */
export async function checkOffline(c: FrameCheckDeps): Promise<FrameCheckOk> {
  const d = await c.newDoc("offline");
  const offCtx = await c.fresh();
  const netErrors: string[] = [];
  offCtx.on("requestfailed", (req) => {
    if (req.url().startsWith(c.origin)) netErrors.push(`${new URL(req.url()).pathname}:${req.failure()?.errorText ?? "failed"}`);
  });
  // The app's worker script, asked for and answered (a failure says whether the editor never asked or the network refused).
  const swScript: string[] = [];
  offCtx.on("request", (req) => {
    if (req.url() == `${c.origin}/api/erga-sw.js`) swScript.push("asked");
  });
  offCtx.on("response", (res) => {
    if (res.url() == `${c.origin}/api/erga-sw.js`) swScript.push(String(res.status()));
  });
  try {
    const page = (await c.signIn(offCtx, "ada", d.address)).page;
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 120)));
    const opened = await c.frameOpens(page, d.marker);
    if (opened.ok !== true) return opened;
    const frame = await c.docFrame(page, d.marker, 5000);
    if (!frame) return fail(`document frame not found before offline: ${await c.describeFrames(page)}`);
    const cacheState = async () => {
      const keys = await page
        .evaluate(async () => {
          const cache = await caches.open("erga-offline-v1");
          return (await cache.keys()).map((r) => new URL(r.url).pathname + new URL(r.url).search);
        })
        .catch(() => [] as string[]);
      const appOk =
        keys.some((u) => u.includes(`/d/${d.id}/files/index.html`) && u.includes("erga-page=")) &&
        keys.some((u) => u.includes(`/d/${d.id}/files/style.css`)) &&
        keys.some((u) => u.includes(`/d/${d.id}/files/dot.svg`)) &&
        keys.some((u) => u.includes("erga-page=") && !u.includes("/files/"));
      // (The frame of now: a page whose own HTML stopped coming loads again by itself, client/inline/own-files.ts.)
      const now = await c.docFrame(page, d.marker, 2000);
      const loaderOk = await (now ?? frame)
        .evaluate(async () => !!(await caches.match("/erga-loader", { cacheName: "erga-pf-loader-v1" })))
        .catch(() => false);
      return { appOk, loaderOk, keys };
    };
    const cached = await c.until(async () => {
      const st = await cacheState();
      return st.appOk && st.loaderOk ? true : null;
    }, c.waitMs);
    if (!cached) {
      const st = await cacheState();
      const swDiag = await page
        .evaluate(async () => {
          const regs = await navigator.serviceWorker?.getRegistrations().catch(() => []);
          const frames = (window as { ergaFrames?: { pfFetched?: unknown[] } }).ergaFrames;
          return {
            ctrl: navigator.serviceWorker?.controller?.state ?? null,
            regs: (regs ?? []).map((r) => ({
              active: r.active?.state ?? null,
              waiting: r.waiting?.state ?? null,
              installing: r.installing?.state ?? null,
            })),
            pf: frames?.pfFetched?.length ?? -1,
            // Whether the editor (client/shell/main.ts, which registers the worker) ran: it sets ergaPage.
            editor: `${"ergaPage" in window ? "ran" : "not run"} ${document.body.className}`,
          };
        })
        .catch(() => null);
      return fail(
        `offline caches did not populate (appOk=${st.appOk}, loaderOk=${st.loaderOk}, keys=${JSON.stringify(st.keys)}, sw=${JSON.stringify(swDiag)}, swScript=${swScript.join(",") || "none"}, net=${JSON.stringify(netErrors.slice(0, 6))}, err=${JSON.stringify(pageErrors.slice(0, 4))})`
      );
    }
    await offCtx.setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" });
    const offFrame = await c.docFrame(page, d.marker, c.waitMs);
    if (!offFrame) return fail(`frame did not render offline: ${await c.describeFrames(page)}`);
    const mediaState = () =>
      offFrame
        .evaluate(() => {
          const h1 = document.querySelector("h1");
          const img = document.getElementById("img") as HTMLImageElement | null;
          return {
            color: h1 ? getComputedStyle(h1).color : "none",
            img: img ? (img.complete ? img.naturalWidth : -1) : -2,
          };
        })
        .catch(() => ({ color: "err", img: -3 }));
    const media = await c.until(async () => {
      const m = await mediaState();
      return m.color == "rgb(0, 128, 128)" && m.img > 0 ? m : null;
    }, 10_000);
    if (!media) {
      const m = await mediaState();
      return fail(`offline frame rendered text, but CSS/image failed (h1=${m.color}, imgWidth=${m.img})`);
    }
    return pass("reloaded offline from app OFFLINE_CACHE + pages LOADER_CACHE (text, CSS, image intact)");
  } finally {
    await offCtx.setOffline(false).catch(() => {});
    await offCtx.close();
  }
}
