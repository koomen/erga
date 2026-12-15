// A document's frame whose worker is slow or never comes: the frame loads again, and the page shows. (A frame's
// loader, client/inline/parent-fetch-loader.ts, needs the pages origin's worker before it can show the document.)
//
// V7, budget 3 s (tests/e2e/budget.ts). The risk it covers: A frame stays blank, or says "This browser can't open
// documents", when its worker's register or install is slow (release-check, 2026-12-15). Each journey needs a fresh
// tab: no worker yet.
import { journey, servers, test } from "../helpers/fixtures";
import { docShows, openViewer } from "./viewer";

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
  // Release-check, 2026-12-15: a worker whose install took 4.03 s. The loader gave up at 4 s and said "The service
  // worker failed to activate" for good. Here the frame's first worker stays installing. (The window's own wait for
  // the frame, READY_MS, is a person's: the loader's ends first, as it did there.)
  test("the frame's first worker never activates: the frame loads again, and the page shows", async ({ tab }) => {
    await tab.page.addInitScript(() => {
      if (window.top == window || sessionStorage.getItem("test:installing")) return;
      sessionStorage.setItem("test:installing", "1");
      (window as any).__ergaTimescale = 0.1;
      const installing = { installing: { state: "installing" }, waiting: null, active: null };
      navigator.serviceWorker.register = () => Promise.resolve(installing as unknown as ServiceWorkerRegistration);
    });
    const { address } = await s.fixture("tall-block");
    await openViewer(tab.page, address);
    await docShows(tab.page, "A page like the homepage");
  });
});
