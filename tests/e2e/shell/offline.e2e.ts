// Offline editing, on one page. The connection goes while you edit: you set a new title, type on, reload, type more;
// back online, every edit reaches the server, merged with what changed there. Then sign-out: it deletes what this browser kept, in the
// app's origin and in each document's pages origin, and a tab that is still open keeps nothing more.
//
// S3, budget 11 s (tests/e2e/budget.ts). The risk it covers: Edits made offline (a new title too) are lost or doubled,
// or the save mark does not say that they are not saved; a signed-out tab keeps writing, or asks the server on with no
// word; a kept page with a refused pass stays blank; a page's files are refused while its tab is busy.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { cdpOf, DISK_MS, F, openEditor, type Editor } from "../helpers/editor";
import { expect, goto, journey, servers, test, until, type Tab } from "../helpers/fixtures";
import { markCard, markOf, marksSeen, marksShown, markThere, watchMark } from "../helpers/save-mark";
import { idOf, runTool } from "../helpers/tools";
import { GRACE_MS } from "../../../shared/browser/unsaved";
import { act, openCard } from "../documents/tree-rows";
import { barOpacity } from "../viewer/viewer";
import { soon } from "./shell";
import { pressOn } from "../helpers/press";

const s = await servers.main();

/** What the save mark's card says of edits that the server does not have, and of a new title (client/shell/main.ts). */
const NOT_SAVED =
  "Edits not saved yet\n\nErga can't reach the server. Your edits are safe in this browser: Erga tries again by itself, and saves them when the connection is back.";
const TITLE_NOT_SAVED =
  "Title not saved yet\n\nErga can't reach the server. The new title is safe in this browser: Erga tries again by itself, and saves it when the connection is back.";
/** Between a person's keys, in steady typing. */
const KEY_MS = 35;
/** Scaled timers for offline checks: short enough to stay fast, wide enough that online steady typing never trips grace under load. */
const OFFLINE_SCALE = 0.25;

/** What an origin keeps for offline, as a frame of it sees it: the worker's copy, the replicas, Erga's worker. */
const KEPT = `(async () => ({
  copy: (await caches.keys()).some((k) => k == "erga-offline-v1" || k == "erga-doc-files-v1" || k == "erga-pf-loader-v1"),
  replicas: (await indexedDB.databases()).some((d) => d.name == "erga-replicas"),
  worker: (await navigator.serviceWorker.getRegistrations()).some((r) => (r.active ?? r.waiting ?? r.installing)?.scriptURL.endsWith("/erga-sw.js")),
}))()`;
const ALL = { copy: true, replicas: true, worker: true };
/** The app origin keeps no Yjs replicas in IndexedDB (only the pages origin does). */
const APP = { copy: true, replicas: false, worker: true };
const NONE = { copy: false, replicas: false, worker: false };
const SHELL_KEYS = `Object.keys(localStorage).filter((k) => k.startsWith("erga:hello:") || k.startsWith("erga:title:"))`;

/** Every socket a page of the tab opens, in each frame: to close them as a lost connection does. (tests/e2e/look.ts has the same, for its step offline.) */
const watchSockets = (page: Page) =>
  page.addInitScript(() => {
    const sockets: WebSocket[] = ((window as any).__sockets = []);
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        sockets.push(this);
      }
    } as typeof WebSocket;
  });

/** The connection goes: the browser offline, and every open socket closed (in the tab and the page's frame). */
async function goOffline(ed: Editor) {
  await ed.page.context().setOffline(true);
  // (Until none opens again: a socket that reconnects in the moment before the browser is offline gets closed too.)
  await until(
    async () => {
      for (const f of ed.page.frames()) await f.evaluate(`(window.__sockets ?? []).forEach((s) => s.close())`).catch(() => {});
      return !(await ed.eval<boolean>(`ergaPage.room.connected`));
    },
    10_000,
    "the tab's socket closed"
  );
}

/** The workers of the tab's origin and the page's are in, and have what the pages loaded before they were theirs. */
async function workersIn(ed: Editor) {
  const active = `navigator.serviceWorker.getRegistration("/").then((r) => !!r?.active)`;
  await until(() => ed.frame<boolean>(active), 10_000, "the page's worker");
  await until(() => ed.eval<boolean>(active), 10_000, "the shell's worker");
  const kept = `caches.open("erga-offline-v1").then((c) => c.match(location.href.replace(/[?#].*$/, "") + "?edit=&erga-page=")).then((r) => !!r)`;
  await until(() => ed.eval<boolean>(kept), 10_000, "the shell's page in the copy");
  const firstPage = `caches.open("erga-offline-v1").then((c) => c.keys()).then((ks) => ks.some((r) => /\\/d\\/[^/]+\\/files\\/index\\.html\\?.*erga-page=/.test(r.url)))`;
  await until(() => ed.eval<boolean>(firstPage), 10_000, "the document's first page in the copy");
  // The shell's worker keeps only its own origin's files (never the document's cross-origin frame URL).
  expect(
    await ed.eval<string[]>(
      `caches.open("erga-offline-v1").then((c) => c.keys()).then((ks) => ks.map((r) => r.url).filter((u) => new URL(u).origin != location.origin))`
    )
  ).toEqual([]);
}

/**
 * Takes the connection's own errors out, offline (a request or a socket that fails): the tab keeps any other. And the
 * refused worker's script (the step that registers a document's file): the browser reports it a second time at
 * times, late, now that the page's frame has a process of its own.
 */
function withoutOffline(tab: Tab) {
  const left = tab.errors.filter(
    (e) =>
      !/^console\.error: (Failed to load resource|WebSocket connection to '[^']*' failed)\b.*net::ERR_(INTERNET_DISCONNECTED|FAILED)\b/.test(
        e
      ) && !/^console\.error: Failed to load resource: the server responded with a status of 403\b/.test(e)
  );
  tab.errors.splice(0, tab.errors.length, ...left);
}

/** The save mark (tests/e2e/helpers/save-mark.ts): edits that are not on the server yet are its red x (shared/browser/unsaved.ts). */
const mark = (ed: Editor) => markOf(ed.page);
const card = (ed: Editor) => markCard(ed.page);

journey("offline, and back; then sign-out", () => {
  const docTitle = () => ed.eval<string>(`document.getElementById("doc-title-text").textContent`);
  let ed: Editor, other: Editor;
  /** The first document's pages origin. */
  let origin: string;

  test("online, steady typing saves as it goes: the mark is the circle, then the check, and never the red x, not for a moment", async ({
    tab,
  }) => {
    await watchSockets(tab.page);
    ed = await openEditor(tab, s, "multi", { timescale: OFFLINE_SCALE });
    await workersIn(ed);
    // Before any edit: all is saved, and there is no mark.
    expect(await mark(ed)).toBe("saved");
    expect(await markThere(ed.page)).toBe(false);
    await ed.clickEnd("main p");
    await watchMark(ed.page);
    // A person's keys, for longer than scaled GRACE_MS: the first edit's wait ends while a later edit is on its way.
    const text = " Oats, honey and tea. Milk.";
    expect(text.length * KEY_MS).toBeGreaterThan(GRACE_MS * OFFLINE_SCALE + 200);
    await ed.page.keyboard.type(text, { delay: KEY_MS });
    await until(() => ed.disk().includes(`${text}</p>`), DISK_MS, "the first edit on disk");
    await soon(() => mark(ed)).toBe("saved");
    const seen = await marksSeen(ed.page);
    expect(seen[0]).toBe("saving");
    expect(seen).not.toContain("error");
  });

  test("the pages origin has Erga's worker only, never a document's file of its name or any other worker", async ({ tab }) => {
    // A file of the worker's name in the document.
    const file = join(ed.dir, "erga-sw.js");
    writeFileSync(file, `self.addEventListener("fetch", (e) => e.respondWith(new Response("owned")));`);
    origin = await ed.frame<string>(`location.origin`);
    await until(() => ed.frame<boolean>(`fetch("erga-sw.js", { cache: "no-store" }).then((r) => r.ok)`), 10_000, "the document's own file");
    // At the origin's root: Erga's parent-fetch worker on pages origin, offline worker on app origin, never the document's file.
    const root = await ed.frame<string>(`fetch("/erga-sw.js", { cache: "no-store" }).then((r) => r.text())`);
    expect(root).toContain("erga-pf-loader-v1");
    expect(root).not.toContain("owned");
    expect(await ed.eval<string>(`fetch("/erga-sw.js", { cache: "no-store" }).then((r) => r.text())`)).toContain("erga-offline-v1");
    // The document's file is only a file, at its own address; as a worker it's refused, and so is any other.
    expect(await ed.frame<string>(`fetch("erga-sw.js", { cache: "no-store" }).then((r) => r.text())`)).toContain("owned");
    expect(
      await ed.frame<number>(`fetch("erga-sw.js", { cache: "no-store", headers: { "Service-Worker": "script" } }).then((r) => r.status)`)
    ).toBe(403);
    expect(await ed.frame<string>(`navigator.serviceWorker.register("erga-sw.js").then(() => "registered", (e) => e.name)`)).not.toBe(
      "registered"
    );
    expect(await ed.frame<string[]>(`navigator.serviceWorker.getRegistrations().then((rs) => rs.map((r) => r.scope))`)).toEqual([
      `${origin}/`,
    ]);
    expect(readFileSync(file, "utf8")).toContain("owned");
    // (The refused worker's script, as the browser reports it: on purpose.)
    await until(() => tab.errors.some((e) => /\b403\b/.test(e)), 5000, "the browser reports the refused worker");
    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/\b403\b/.test(e)));
  });

  // The browser stops a worker after 30 s with no request, and the worker forgets its ports: the page's next file asks
  // the tab for a new one. A tab busy for longer than the worker's first wait, 2.5 s (the editor's tab of a large
  // document), had the page's script and every file that it fetched refused with 503 (Pete's plans-app.js, 2026-12-13).
  test("the browser stopped the pages' worker, and the tab is busy as the page asks for a file: the file waits for the tab, and loads", async () => {
    const cdp = await cdpOf(ed.page);
    const running = new Map<string, boolean>();
    const seen = (e: { versions: { versionId: string; scriptURL: string; runningStatus: string }[] }) => {
      for (const v of e.versions) if (v.scriptURL == `${origin}/erga-sw.js`) running.set(v.versionId, v.runningStatus != "stopped");
    };
    cdp.on("ServiceWorker.workerVersionUpdated", seen);
    await cdp.send("ServiceWorker.enable");
    try {
      const live = () => [...running].filter(([, on]) => on).map(([id]) => id);
      await until(() => live().length > 0, 5000, "the pages' worker runs");
      // The tab is busy for 2.7 s from the moment the page's ask for a port comes (before the viewer hears it).
      await ed.eval(
        `(addEventListener("message", function busy(e) { if (e.data?.type != "erga-pf-ready") return; removeEventListener("message", busy, true); window.__busied = true; const t = performance.now(); while (performance.now() - t < 2700); }, true), true)`
      );
      for (const versionId of live()) await cdp.send("ServiceWorker.stopWorker", { versionId });
      await until(() => live().length == 0, 5000, "the pages' worker stopped");
      expect(
        await ed.frame<string>(
          `fetch("erga-sw.js", { cache: "no-store" }).then(async (r) => r.status + " " + (await r.text()).includes("owned"))`
        )
      ).toBe("200 true");
      expect(await ed.eval<boolean>(`window.__busied`)).toBe(true);
    } finally {
      cdp.off("ServiceWorker.workerVersionUpdated", seen);
      await cdp.send("ServiceWorker.disable");
    }
  });

  test("offline: type on, see the red x, reload, type more; nothing reaches the server", async ({ tab }) => {
    ed.write(ed.disk().replace("</main>", "<p id='trail'>Bring boots</p></main>"));
    await soon(() => ed.textOf("#trail")).toBe("Bring boots");
    await goOffline(ed);
    // Offline with no edit: still saved. The check of the last save stayed for a moment and faded away: there is no mark.
    await ed.settle();
    expect(await mark(ed)).toBe("saved");
    await soon(() => markThere(ed.page)).toBe(false);
    expect((await marksShown(ed.page)).slice(-3)).toEqual(["saved", "saved, fading", "saved, gone"]);
    // (No animation stays on it: the trap at the top of client/inline/bars.css.)
    expect(await ed.eval<number>(`document.getElementById("save-state").getAnimations({ subtree: true }).length`)).toBe(0);
    // The document's title, set offline, is an edit too: it shows at once, and the mark is the circle.
    await openCard(ed.page);
    await act(ed.page, "index.html", "rename");
    await until(() => ed.eval<boolean>(`document.activeElement?.id == "naming-title"`), 5_000, "the title's card");
    await ed.page.keyboard.type("Field notes");
    await ed.page.keyboard.press("Enter");
    await soon(docTitle).toBe("Field notes");
    // (The mark is back at once, and its circle turns while it saves: a person sees that something happens.)
    expect(await mark(ed)).toBe("saving");
    expect(await markThere(ed.page)).toBe(true);
    expect(await ed.eval<string>(`document.querySelector("#save-state .save-ring").getAnimations()[0].playState`)).toBe("running");
    await ed.clickEnd("main p");
    await ed.type(" Eggs.");
    await soon(() => mark(ed), 10_000).toBe("error");
    // Typing fades the breadcrumbs, but the bar carrying the red x stays solid.
    await soon(() => barOpacity(ed.page)).toEqual(["0.55", "1"]);
    // The mark is left of the buttons' bar: it touches the bar's left side, outside it.
    expect(
      await ed.eval<boolean>(`(() => {
        const m = document.querySelector("#save-state .save-mark").getBoundingClientRect(), bar = document.querySelector(".erga-view-buttons").getBoundingClientRect();
        return m.width > 0 && Math.abs(bar.left - m.right) <= 1 && m.top > bar.top && m.bottom < bar.bottom;
      })()`)
    ).toBe(true);
    // The red x alone raises no alert, and shows no card. A click on it opens its card, which says what failed (the
    // title, then the edits) and that Erga tries again; a press on the page closes it, and so does Escape, with the
    // caret in the page: the red x stays.
    expect((await ed.alerts()).view).toBe("none");
    expect(await card(ed)).toBeNull();
    await pressOn(ed.page, "#save-state .save-mark");
    await ed.page.mouse.move(10, 400);
    await soon(() => card(ed), 10_000).toBe(`${TITLE_NOT_SAVED}\n\n${NOT_SAVED}`);
    await ed.clickEnd("main p");
    await soon(() => card(ed)).toBeNull();
    await pressOn(ed.page, "#save-state .save-mark");
    await ed.page.mouse.move(10, 400);
    await ed.press("Escape");
    await soon(() => card(ed)).toBeNull();
    expect(await mark(ed)).toBe("error");
    await ed.clickEnd("#trail");
    await ed.type(" for the creek.");
    // A different line changed, and the whole paragraph containing the offline edit was removed.
    ed.write(
      ed.disk().replace("<h1>Field guide</h1>", "<h1>Field guide, second edition</h1>").replace("<p id='trail'>Bring boots</p>", "")
    );

    await ed.page.reload();
    // The shell is up, and the editor on the page, from what this browser kept.
    await until(() => ed.eval<boolean>(`!!window.ergaPage`).catch(() => false), 10_000, "the shell, from the browser's copy");
    await until(
      () => ed.frame<boolean>(`!!window.ergaFrame?.page && ${F}.querySelectorAll("[data-erga-text]").length > 0`),
      10_000,
      "the editor on the page, offline"
    );
    await soon(() => ed.textOf("main p"), 10_000).toContain("Milk. Eggs.");
    // The page's own stylesheet came from the copy too.
    expect(await ed.frame<string>(`getComputedStyle(${F}.body).maxWidth`)).not.toBe("none");
    await soon(() => mark(ed), 10_000).toBe("error");
    expect(await docTitle()).toBe("Field notes");
    await ed.clickEnd("main p");
    await ed.type(" Bread.");
    await soon(() => ed.textOf("main p")).toContain("Milk. Eggs. Bread.");
    expect(ed.disk(), "nothing reached the server while offline").not.toContain("Eggs.");
    expect(await ed.textOf("h1"), "nor the server's change this tab").toBe("Field guide");
    // Offline, a request or a socket fails at any time, and the browser logs it. The next step, online, takes these out
    // of the tab's errors, and fails for any other error of this step.
    tab.strict = false;
  });

  test("back online: every edit reaches the server, with the change made there, each once; the mark is the check again", async ({
    tab,
  }) => {
    await ed.page.context().setOffline(false);
    await until(
      () => {
        const d = ed.disk();
        return d.includes("<h1>Field guide, second edition</h1>") && d.includes(" Milk. Eggs. Bread.</p>");
      },
      DISK_MS,
      "both edits on disk",
      () => ed.disk()
    );
    await soon(() => ed.textOf("h1"), 10_000).toBe("Field guide, second edition");
    await soon(() => mark(ed), 10_000).toBe("saved");
    await soon(async () => (await runTool(s.root, "ls", { document: await idOf(ed.address) })).result?.title).toBe("Field notes");
    for (const once of ["Milk.", "Eggs.", "Bread.", "second edition"])
      expect(ed.disk().split(once).length, `${once} is not doubled`).toBe(2);
    expect(ed.disk(), "the offline edit stays private until placed").not.toContain("creek");
    const draft = tab.page.frameLocator("#frame").locator("erga-draft");
    await draft.getByRole("button", { name: "Later" }).click();
    await ed.page.reload();
    await ed.loaded();
    await draft.getByRole("button", { name: "Later" }).click();
    await draft.getByRole("button", { name: "Review offline edit" }).click();
    expect(await draft.locator("textarea").inputValue()).toBe(" for the creek.");
    await ed.clickEnd("main p");
    await draft.getByRole("button", { name: "Insert at cursor" }).click();
    await soon(() => ed.textOf("main p")).toContain("Bread. for the creek.");
    await ed.press("ControlOrMeta+z");
    await soon(() => ed.textOf("main p")).toMatch(/Bread[.]$/);
    expect(await ed.textOf("h1")).toBe("Field guide, second edition");
    expect(await ed.frame<number>(`document.querySelectorAll("#trail").length`)).toBe(0);
    withoutOffline(tab);
    tab.strict = true;
  });

  // When the app origin's offline copy lacks the document file and the server is unreachable, Erga shows its own
  // recovery note (never a blank frame); clicking Try again once the server answers loads the document.
  test("an uncached document page when the server is unreachable: the page says so; Try again loads it once the server answers", async ({
    tab,
  }) => {
    const page = tab.page;
    const at = new URL(ed.address);
    const id = await idOf(ed.address);
    const worker = page
      .context()
      .serviceWorkers()
      .find((w) => w.url() == `${at.origin}/erga-sw.js`)!;
    // The app-origin copies of the document's page (OFFLINE_CACHE): whether each holds both edits of the steps before.
    const copies = (evict: boolean) =>
      worker.evaluate(
        async ([id, evict]) => {
          const c = await caches.open("erga-offline-v1"),
            out: boolean[] = [];
          for (const k of await c.keys())
            if (k.url.includes(`/d/${id}/files/index.html`)) {
              const html = await (await c.match(k))!.text();
              out.push(html.includes("Field guide, second edition") && html.includes("Milk. Eggs. Bread."));
              if (evict) await c.delete(k);
            }
          return out;
        },
        [id, evict] as const
      );
    // Trap: the copy is written after the page shows the edits: the worker keeps an answer after it gave it (waitUntil),
    // and the shell keeps the editor's text (keepParentFetchPage, from a copy it read before). Under load such a write
    // landed after the eviction, and the page came from the copy with no fetch (a gate, 2026-12-10: the route saw none).
    // So the copy is evicted once it holds both edits, and the tab has left the document, so the shell writes no more.
    await soon(() => copies(false), 10_000).toEqual([true]);
    await page.goto("about:blank");
    await copies(true);
    // The app's worker answers the shell from its copy, as when offline, while /d/<id>/files/index.html cannot reach the server.
    await worker.evaluate(() => Object.defineProperty(navigator, "onLine", { get: () => false, configurable: true }));
    let failFiles = true;
    // Each fetch of the page that the route saw (a pass: about five, each from the app's worker, each refused).
    const hits: string[] = [];
    await page.context().route(new RegExp(`/d/${id}/files/index\\.html`), (r) => {
      hits.push(`${new Date().toISOString().slice(17, 23)}${r.request().serviceWorker() ? " (worker)" : ""}`);
      return failFiles ? r.abort("failed") : r.continue();
    });
    await goto(page, `${ed.address}?edit`);
    const note = () => page.evaluate(() => document.querySelector(".erga-frame-failed")?.textContent ?? null);
    // A failure says what the frames showed, whether the worker still says it's offline (a worker that the browser
    // started again forgot it), which fetches of the page the route saw, and which worker controls each frame.
    const showed = async () => ({
      frames: await Promise.all(
        page.frames().map(async (f) => [f.url(), await f.evaluate(() => document.body?.innerText.slice(0, 120) ?? null).catch(() => "?")])
      ),
      workerOnline: await worker.evaluate(() => navigator.onLine).catch(() => "no worker"),
      // None: the page came from a copy.
      routed: hits,
      now: new Date().toISOString().slice(17, 23),
      controllers: await Promise.all(
        page.frames().map((f) => f.evaluate(() => navigator.serviceWorker?.controller?.scriptURL ?? null).catch(() => "?"))
      ),
    });
    await soon(note, 10_000)
      .toBe("Erga couldn\u2019t load this page. Check your connection and try again.Try again")
      .catch(async (e: Error) => {
        throw new Error(`${e.message}\nwhat the page showed: ${JSON.stringify(await showed())}`);
      });
    // The server answers again.
    failFiles = false;
    await worker.evaluate(() => delete (navigator as { onLine?: boolean }).onLine);
    await pressOn(page, ".erga-frame-failed button");
    await ed.loaded();
    expect(await ed.textOf("h1")).toBe("Field guide, second edition");
    expect(await note()).toBeNull();
    // (The failed file fetches while unreachable, as the browser logs them: on purpose.)
    tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 502|net::ERR_FAILED/.test(e)));
  });

  // Before, the tab that stayed open kept its copy and its replica again as soon as it typed.
  test("sign-out in another tab: this tab types on, and keeps nothing more in either origin", async ({ tab }) => {
    await soon(() => ed.frame(KEPT)).toEqual(ALL);
    await soon(() => ed.eval(KEPT)).toEqual(APP);
    expect((await ed.eval<string[]>(SHELL_KEYS)).length).toBeGreaterThan(0);
    // Tab B signs out.
    const b = await tab.page.context().newPage();
    await b.goto(`${new URL(ed.address).origin}/auth/logout`);
    await until(
      () => b.evaluate(() => location.pathname == "/" && document.readyState == "complete").catch(() => false),
      10_000,
      "tab B signed out"
    );
    await b.close();
    await soon(async () => ({ app: await ed.eval(KEPT), pages: await ed.frame(KEPT) })).toEqual({ app: NONE, pages: NONE });
    expect(await ed.eval<string[]>(SHELL_KEYS)).toEqual([]);

    // Tab A types: the edit reaches the room, and nothing goes into this browser's storage again.
    await ed.clickEnd("main p");
    await ed.type(" Jam.");
    await until(() => ed.disk().includes(" Milk. Eggs. Bread. Jam.</p>"), DISK_MS, "the edit on disk");
    await until(async () => (await ed.source()).includes("Jam."), 10_000, "the editor has the edit");
    expect({ app: await ed.eval(KEPT), pages: await ed.frame(KEPT) }, "each origin keeps nothing").toEqual({ app: NONE, pages: NONE });
    expect(await ed.eval<string[]>(SHELL_KEYS)).toEqual([]);
    withoutOffline(tab);
    // This tab is signed out: the server refuses what its shell asks for (401), at any time from now, and the browser
    // logs each refusal. The next step, signed in again, takes them out, and fails for any other error of this step.
    tab.strict = false;
  });

  // Before, the tab asked on (a key, each socket) every few seconds, for as long as it was open, and said nothing.
  test("this tab's sockets go, and the server refuses new ones (401): the tab says Sign in here, and asks no more by itself", async () => {
    // The tab's own sockets: its room, the version that viewers see, its agent. (The page's own has an edit key, which
    // holds for a while: it may come back one time, and saves what the person types.)
    const sockets = () => ed.eval<number[]>(`(window.__sockets ?? []).map((s) => s.readyState)`);
    // As with a lost connection. Each socket tries again, and the server refuses it.
    for (const f of ed.page.frames()) await f.evaluate(`(window.__sockets ?? []).forEach((s) => s.close())`).catch(() => {});
    const said = () =>
      ed.eval<{ text: string; to: string } | null>(`(() => {
        const n = document.querySelector(".erga-live-note"), a = n?.querySelector("a");
        return n && a ? { text: n.textContent, to: a.getAttribute("href") } : null;
      })()`);
    await soon(said).toEqual({ text: "You are signed out. Sign in", to: "/auth/sign-in" });
    // Each is closed, and none opens again: the same ones after a request and its answer.
    await soon(async () => (await sockets()).every((state) => state == 3)).toBe(true);
    const closed = await sockets();
    expect(await ed.eval<number>(`fetch("/api/agent").then((r) => r.status)`)).toBe(401);
    expect(await sockets()).toEqual(closed);
  });

  test("signed in again, on another document: the browser keeps again; that document's copy and replica are its own", async ({ tab }) => {
    // (With no cookie, the dev server signs a request in.)
    await tab.page.context().clearCookies();
    other = await openEditor(tab, s, "page");
    // (What the server refused the signed-out tab, as the browser logged it: its requests, and its sockets' last tries.)
    tab.errors.splice(
      0,
      tab.errors.length,
      ...tab.errors.filter((e) => !/status of 401 \(Unauthorized\)|^console\.error: WebSocket connection to '[^']*' failed/.test(e))
    );
    await workersIn(other);
    await other.clickEnd("h1");
    await other.type("!");
    await soon(() => other.frame(KEPT)).toEqual(ALL);
    await soon(() => other.eval(KEPT)).toEqual(APP);
    const otherId = await idOf(other.address);
    const here = await other.frame<{ origin: string; urls: string[]; rooms: string[] }>(`(async () => {
      const c = await caches.open("erga-pf-loader-v1");
      const urls = (await c.keys()).map((r) => r.url);
      const db = await new Promise((r) => { const o = indexedDB.open("erga-replicas"); o.onsuccess = () => r(o.result); });
      const rooms = await new Promise((r) => { const q = db.transaction("rooms").objectStore("rooms").getAllKeys(); q.onsuccess = () => r(q.result); });
      return { origin: location.origin, urls, rooms };
    })()`);
    const appUrls = await other.eval<string[]>(`caches.open("erga-offline-v1").then((c) => c.keys()).then((ks) => ks.map((r) => r.url))`);
    expect(here.origin).not.toBe(origin);
    expect(here.urls.filter((u) => u.startsWith(here.origin)).length, "its own loader is in its copy").toBeGreaterThan(0);
    expect(
      here.urls.filter((u) => u.startsWith(origin)),
      "nothing of the first document's"
    ).toEqual([]);
    expect(
      appUrls.some((u) => u.includes(`/d/${otherId}/files/index.html`)),
      "its page is in the app copy"
    ).toBe(true);
    expect(here.rooms.length, "one document's replica").toBe(1);
  });

  test("the document is deleted while it is open in the editor: the note says so, and its sockets are closed for good", async ({ tab }) => {
    expect((await runTool(s.root, "delete_document", { document: await idOf(other.address) })).status).toBe(200);
    await soon(() => other.eval<string | null>(`document.querySelector(".erga-live-note")?.textContent ?? null`), 10_000).toBe(
      "This document was deleted."
    );
    // The shell's connection has ended (shared/socket-phase.ts: it never comes back by itself), and the frame opens no room socket.
    await soon(() => other.eval<string>(`ergaPage.socket.status`)).toBe("gone");
    await soon(() =>
      other.eval<number[]>(`(window.__sockets ?? []).filter((w) => w.url.includes("/api/room")).map((w) => w.readyState)`)
    ).toEqual([3]);
    expect(
      await other.frame<number[]>(`(window.__sockets ?? []).filter((w) => w.url.includes("/api/room")).map((w) => w.readyState)`)
    ).toEqual([]);
    // What the page still asks of the deleted document, the server refuses (404), at any time from now, and the browser
    // logs it. The last step looks at the tab's errors itself, and fails for any other one.
    tab.strict = false;
  });

  test("sign-out deletes every offline copy in this browser: the app's origin's and the document's pages origin's", async ({ tab }) => {
    const pages = await other.frame<string>(`location.origin`);
    expect({ app: await other.eval(KEPT), pages: await other.frame(KEPT) }, "before, each origin keeps its copy").toEqual({
      app: APP,
      pages: ALL,
    });
    expect((await other.eval<string[]>(SHELL_KEYS)).length).toBeGreaterThan(0);
    // Sign out, from the account menu's link.
    await other.eval(`location.assign("/auth/logout")`);
    await until(
      () => other.page.evaluate(() => location.pathname == "/" && document.readyState == "complete").catch(() => false),
      10_000,
      "signed out, on the homepage"
    );
    await soon(() => other.eval(KEPT)).toEqual(NONE);
    expect(await other.eval<string[]>(SHELL_KEYS)).toEqual([]);
    // The pages origin, in a frame of this page as the editor's was.
    await other.eval(
      `new Promise((r) => { const f = document.createElement("iframe"); f.id = "probe"; f.src = ${JSON.stringify(`${pages}/erga-sw.js`)}; f.onload = r; document.body.append(f); })`
    );
    const probe = other.page.frames().find((f) => f.url().startsWith(pages))!;
    await soon(() => probe.evaluate(KEPT)).toEqual(NONE);
    expect(tab.errors.filter((e) => !/status of 404|WebSocket connection to .* failed/.test(e))).toEqual([]);
  });
});
