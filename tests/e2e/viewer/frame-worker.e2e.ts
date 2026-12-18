// A document's frame whose worker is slow or never comes. (A frame's
// loader, client/inline/parent-fetch-loader.ts, needs the pages origin's worker before it can show the document.)
//
// V7, budget 3 s (tests/e2e/budget.ts). The risk it covers: A frame stays blank, or says "This browser can't open
// documents", when its worker's register or install is slow (release-check, 2026-12-15). Each journey needs a fresh
// tab: no worker yet.
import { expect, journey, knownBug, servers, test, until } from "../helpers/fixtures";
import { docShows, inDoc, openViewer } from "./viewer";

const s = await servers.main();

journey("a document's worker that doesn't register", () => {
  // Release-check, 2026-12-15: the pages origin's /erga-sw.js got no answer, and the frame's loader waited for its
  // worker for good: the frame stayed blank. Here the frame's first register never answers.
  test("the frame's first register of its worker never answers: the frame loads again, and the page shows", async ({ tab }) => {
    await tab.page.addInitScript(() => {
      if (window.top == window) (window as any).__ergaTimescale = 0.1;
      else if (!sessionStorage.getItem("test:hung")) {
        sessionStorage.setItem("test:hung", "1");
        navigator.serviceWorker.register = () => new Promise(() => {});
      }
    });
    const { address } = await s.fixture("tall-block");
    await openViewer(tab.page, address);
    await docShows(tab.page, "A page like the homepage");
  });
});

journey("a document's worker that doesn't install in time", () => {
  // Known bug from the December 15 release check: the first install took 4.028 s. The 4 s timeout leaves an
  // error on screen. Only mark that outcome as expected to fail, so a test setup error still fails the suite.
  test("the first worker never activates: the document should still open", async ({ tab }) => {
    await tab.page.addInitScript(() => {
      if (window.top == window || sessionStorage.getItem("test:installing")) return;
      sessionStorage.setItem("test:installing", "1");
      const frame: Window = window;
      const later = frame.setTimeout.bind(frame);
      frame.setTimeout = (fn, ms, ...args) => later(fn, ms == 4000 ? 10 : ms, ...args);
      const installing = { installing: { state: "installing" }, waiting: null, active: null };
      navigator.serviceWorker.register = () => Promise.resolve(installing as unknown as ServiceWorkerRegistration);
    });
    const { address } = await s.fixture("tall-block");
    await openViewer(tab.page, address);
    const title = "A page like the homepage";
    const failure = "The service worker failed to activate.";
    const text = await until(
      async () => {
        const body = await inDoc<string>(tab.page, "document.body.innerText");
        return body && (body.includes(title) || body.includes(failure)) ? body : null;
      },
      5000,
      "the document or the worker activation error"
    );
    await knownBug(async () => expect(text).toContain(title))(undefined);
  });
});
