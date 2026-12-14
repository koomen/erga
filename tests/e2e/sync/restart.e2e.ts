// A restart or a kill of the server loses nothing. One journey on a server of this file's own, which stops three
// times: as a deploy stops it (SIGTERM), as a crash does (SIGKILL), and as a crash that also loses the rooms' saved
// history. Two people have a document open in the editor all along (the second came in by the viewer and the pencil,
// and loads the tab again while the server is down), a third person with no browser edits another
// document, and a document of several pages, which nobody has open, has an empty folder and an agent's edit, each
// answered just before a stop. After each start: all that was typed is there one time, also what was typed while the
// server was down and what was not yet stored, and every page, folder and answered edit is still there. After the
// lost history, the rooms start again from the files, and refuse a replica of the old history.
//
// A fourth person's page has its room socket held before it connects (a slow network): the editor opens from the
// room's state, which the tab asked for by a plain request, and what the person types before the socket joins arrives
// one time: with a server that stays up, and with one that stops and starts before the socket joins.
//
// Until its second stop, the server writes nothing by itself (NEVER), so "not yet stored" holds for sure when it
// stops; each check reads the file on disk first. Trap: a room writes all that it holds a write delay after its
// first change since its last write, not after its last one. With a delay of 1.5 s, a step's edit was stored
// whenever the step came more than 1.5 s after an earlier change (a person who joined, a page back in the room).
//
// Y2, budget 10 s (tests/e2e/budget.ts). The risk it covers: A deploy or a crash loses edits, doubles the document, or
// loses pages; in a document that nobody has open, it loses a folder or an agent's edit that the server answered for. A
// tab that loads again while the server is down fails, though the browser has a copy of its page; or it opens, and
// loads again by itself after the server is back.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, journey, servers, test, until, withoutOutage, type Tab } from "../helpers/fixtures";
import { F, openEditor, type Editor } from "../helpers/editor";
import { holdRoomSockets } from "../helpers/hold";
import { runTool, textOf, treeOp } from "../helpers/tools";
import { converged, crowd, roomOf, secondPage, type Person, type Room } from "./room";

/** A write delay that never ends in a journey: the server writes only as it stops (SIGTERM). */
const NEVER = "3600000";
/** How long after an edit the server writes it to storage, from its third start on. */
const WRITE_MS = 50;
const s = await servers.of("sync-restart", { env: { ERGA_AGENT_MODEL: "script", ERGA_WRITE_DELAY_MS: NEVER } });

const PAGE = (title: string) =>
  `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${title}</title>\n</head>\n<body>\n<h1>${title}</h1>\n<p>A page.</p>\n</body>\n</html>\n`;

/**
 * A document of several pages, with an empty folder, made last. Not linked to a folder on disk: the server alone has
 * it, and writes nothing of it as it stops. Was a bug: the folder was in the room's journal a write delay after the
 * answer, and a server stopped meanwhile had lost it.
 */
async function site(): Promise<string> {
  const made = await runTool(s.root, "create_document", {
    title: "Restart",
    slug: `restart-${crypto.randomUUID().slice(0, 8)}`,
    files: { "index.html": PAGE("Home") },
  });
  if (!made.ok) throw new Error(`create_document: ${made.status} ${made.error}`);
  const { id } = JSON.parse(textOf(made.result)) as { id: string; address: string };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await runTool(s.root, name, { document: id, ...args });
    if (!r.ok) throw new Error(`${name}: ${r.status} ${r.error}`);
  };
  await tool("write", { files: { "blog/post.html": PAGE("A post"), "about.html": PAGE("About") } });
  const folder = await treeOp(s.root, id, { op: "new_folder", path: "empty" });
  if (!folder.ok) throw new Error(`new_folder: ${folder.status} ${folder.error}`);
  return id;
}

/**
 * The errors of the pages themselves so far. Not the browser's lines for a request that failed because the server
 * was down, or for a socket that was cut before it opened (the server stopped, or the page loaded again).
 */
const ownErrors = (tab: Tab) =>
  withoutOutage(tab.errors).filter(
    (e) =>
      !/^console\.error: WebSocket connection to '[^']*' failed: Connection closed before receiving a handshake response/.test(e) &&
      // (A request of a tab that loaded again while the server was down: Erga's worker had no copy to answer it with.)
      !/^console\.error: Failed to load resource: net::ERR_FAILED\b/.test(e)
  );

/** The document's pages and folders, in short: a folder ends in "/". */
async function pagesOf(id: string): Promise<string[]> {
  const r = await runTool<{ entries: { path: string; type: string }[] }>(s.root, "ls", { document: id });
  if (!r.ok) throw new Error(`ls: ${r.status} ${r.error}`);
  return r.result!.entries.map((e) => `${e.path}${e.type == "folder" ? "/" : ""}`);
}

/** The limit of a step that starts the server again: a start takes about 1 s, and several on a busy machine. */
const START_MS = 30_000;

journey("a restart, a kill, and a kill that loses the history", () => {
  let a: Editor, b: Editor, fay: Editor, pages: string, room: Room, file: string, cy: Person, epoch: string | undefined;
  /** The fourth person's room sockets, held before they connect. */
  let held: { open: () => Promise<void> };
  const subheads = async () => [await a.textOf("h2"), await b.textOf("h2"), await fay.textOf("h2")];
  /** What the second person's page said on its console. */
  const said: string[] = [];
  const people = crowd();
  test.afterAll(() => people.leave());
  /** The two pages hold the same source, with one heading, and `text` in it. */
  const pagesAgree = async (text: string) => {
    await until(
      async () => (await b.textOf("h1")) == text && (await a.textOf("h1")) == text,
      10_000,
      `both pages show "${text}"`,
      async () => [await a.textOf("h1"), await b.textOf("h1")]
    );
    const source = await a.source();
    expect(await b.source()).toBe(source);
    expect(source.split("<h1>").length, "one heading").toBe(2);
    expect(source).toContain(`<h1>${text}</h1>`);
    // No "out of date" notice, and no error of the page's own (the browser's lines for the server that was down do not count).
    expect(await a.eval<boolean>(`document.getElementById("welcome").hidden`)).toBe(true);
  };

  test("two people open a document, a third edits another, and a document of several pages is stored", async ({ tab }) => {
    const made = site();
    // (The pages' errors are checked by hand after each start: while the server is down, the browser logs each request that fails.)
    a = await openEditor(tab, s, "page", { query: "?user=Ada", allowErrors: true });
    b = await secondPage(tab, a, "Bo", "pencil");
    b.page.on("console", (m) => said.push(m.text()));
    const other = await s.fixture("page");
    room = roomOf(other.address);
    file = join(other.dir, "index.html");
    cy = await people.join(room, "Cy");
    pages = await made;
    expect(await pagesOf(pages)).toEqual(expect.arrayContaining(["empty/", "blog/post.html", "about.html"]));
  });

  // Fails if the editor waits for the socket again: the page's socket does not connect before `held.open()`.
  test("a person whose socket is slow has the editor before the socket joins, and what is typed meanwhile arrives one time", async ({
    tab,
  }) => {
    fay = await secondPage(tab, a, "Fay", "editor", async (page) => (held = await holdRoomSockets(page)));
    expect(await fay.eval<boolean>("ergaPage.room.connected"), "the socket has not joined").toBe(false);
    await fay.clickEnd("h2");
    await fay.type(" EARLY");
    expect(await fay.textOf("h2")).toBe("What changed EARLY");
    expect(await a.textOf("h2"), "the room does not have it yet").toBe("What changed");
    await held.open();
    await until(async () => (await subheads()).every((t) => t == "What changed EARLY"), 5000, "the others have it", subheads);
    // The tab loads again, and its socket is held again, until the server has stopped and started.
    await fay.page.reload();
    await fay.loaded();
  });

  test("the server stops as for a deploy: an edit made just before, which nobody else holds, is written on the way out", async () => {
    cy.insertAfter("<h1>", "JUST-IN-TIME ");
    await until(async () => (await room.served())?.includes("<h1>JUST-IN-TIME "), 3000, "the room has the edit");
    cy.leave();
    expect(readFileSync(file, "utf8"), "the edit is not stored yet").not.toContain("JUST-IN-TIME ");
    // An agent's edit in the document that nobody has open: answered, so stored (was a bug: a write delay later).
    const edit = await runTool(s.root, "edit", {
      document: pages,
      path: "about.html",
      edits: [{ oldText: "A page.", newText: "LAST-CALL." }],
    });
    expect(edit.ok, edit.error).toBe(true);
    await s.halt("SIGTERM");
    expect(readFileSync(file, "utf8")).toContain("<h1>JUST-IN-TIME ");
  });

  // Was a bug (erga.dev, 22 November, around a deploy): the tab's page had no copy at ?edit, where the pencil had taken
  // the tab, and Erga's worker failed the load (the browser's error page).
  test("while the server is down, a person types on: the page keeps the text; the other person's tab, in by the pencil, loads again and opens the editor from the browser's copy", async () => {
    await until(() => a.eval<boolean>("!ergaPage.room.connected"), 5000, "Ada's page sees that the server is gone");
    await a.clickEnd("h1");
    await a.type(" offline");
    await expect.poll(() => a.textOf("h1")).toBe("Launch notes offline");
    await b.page.reload();
    await until(
      async () =>
        (await b.eval<boolean>(`!!window.ergaPage && document.body.classList.contains("erga-editing")`)) &&
        (await b.frame<boolean>(`!!window.ergaFrame?.page && ${F}.querySelectorAll("[data-erga-text]").length > 0`)),
      10_000,
      "Bo's editor on the page, from the browser's copy"
    );
    expect(new URL(b.page.url()).search).toBe("?user=Bo&edit");
    // The person whose socket never joined types too. (After Bo's tab loaded: it opened from the browser's copy, which
    // the tabs of one browser share, and would have this text from there.)
    await fay.clickEnd("h2");
    await fay.type(" INSIDE");
    expect(await fay.textOf("h2")).toBe("What changed EARLY INSIDE");
  });

  test("the server starts again: the other person gets what was typed meanwhile, nothing is doubled, and the pages and the empty folder are there", {
    timeout: START_MS,
  }, async ({ tab }) => {
    await s.start();
    await pagesAgree("Launch notes offline");
    // The fourth person's socket joins only now, a server later: the same history, so its typing arrives, one time.
    expect(await a.textOf("h2"), "the room does not have it yet").toBe("What changed EARLY");
    await held.open();
    await until(async () => (await subheads()).every((t) => t == "What changed EARLY INSIDE"), 10_000, "all have it", subheads);
    expect(await fay.textOf("h1")).toBe("Launch notes offline");
    expect(await fay.source()).toBe(await a.source());
    await fay.page.close();
    expect(ownErrors(tab)).toEqual([]);
    // The edit made just before the stop: a newcomer gets it, and storage has it.
    cy = await people.join(room, "Cy");
    expect(cy.str()).toContain("<h1>JUST-IN-TIME ");
    expect((await room.stored())?.text).toContain("<h1>JUST-IN-TIME ");
    expect(await pagesOf(pages)).toEqual(expect.arrayContaining(["empty/", "blog/post.html", "about.html"]));
    expect(textOf((await runTool(s.root, "read", { document: pages, path: "about.html" })).result)).toContain("LAST-CALL.");
  });

  test("the server is killed, with edits that are not yet stored", async () => {
    // (Ada's page is in the room again: its socket tries again on a timer of its own, up to 2.5 s after the start.)
    await until(() => a.frame<boolean>("ergaFrame.collab.connected"), 5000, "Ada's page is in the room again");
    await a.type(", twice");
    cy.insertAfter("<h1>", "UNSAVED ");
    await until(
      async () =>
        (await room.served())?.includes("<h1>UNSAVED ") &&
        (await fetch(`${a.address}/doc/index.html`).then((r) => r.text())).includes("offline, twice"),
      3000,
      "the rooms have the edits"
    );
    expect(readFileSync(file, "utf8"), "the edit is not stored yet").not.toContain("UNSAVED ");
    expect(a.disk(), "the typing is not stored yet").not.toContain(", twice");
    await s.halt("SIGKILL");
    expect(readFileSync(file, "utf8"), "the kill stored nothing").not.toContain("UNSAVED ");
    expect(a.disk()).not.toContain(", twice");
    await until(() => !cy.connected, 5000, "the third person sees that the server is gone");
  });

  test("the server starts again: the edits that the open pages and people held come back one time, and the pages and the empty folder are there", {
    timeout: START_MS,
  }, async ({ tab }) => {
    const checked = b.page.waitForResponse((r) => r.request().headers()["x-erga-check"] == "build", { timeout: START_MS });
    // From here on the server writes soon after an edit: the next kill finds the files with all the edits.
    await s.start({ ERGA_WRITE_DELAY_MS: String(WRITE_MS) });
    await until(() => cy.synced || cy.refused, 10_000, "the third person is back in the room, or refused");
    expect(cy.refused, "the room kept its history: it takes the person back").toBe(false);
    const text = await converged([cy, await people.join(room, "Di")], 10_000);
    expect(text).toContain("<h1>UNSAVED JUST-IN-TIME ");
    expect(text.split("<h1>").length, "one heading").toBe(2);
    await pagesAgree("Launch notes offline, twice");
    expect(ownErrors(tab)).toEqual([]);
    // Was a bug (GitHub's release run, 22 November): the tab from the browser's copy holds the viewer's page at ?edit.
    // It asked for the build of the page at its address, the editor's, and loaded again a moment later: in the
    // middle of a later step, on a slow machine.
    expect(new URL((await checked).url()).search, "the second person's page asks for the build of the page it is").toBe("?user=Bo");
    // (Its answer is in: live.js decides at once.)
    await b.eval(`new Promise((r) => setTimeout(r, 0))`);
    expect(said.filter((t) => t.includes("a new release"))).toEqual([]);
    expect(await pagesOf(pages)).toEqual(expect.arrayContaining(["empty/", "blog/post.html", "about.html"]));
  });

  test("the server is killed and the rooms lose their saved history, while one page's socket is dead and people type on", async () => {
    await until(
      () => readFileSync(file, "utf8").includes("<h1>UNSAVED ") && a.disk().includes(", twice"),
      WRITE_MS + 5000,
      "the files have all the edits"
    );
    epoch = cy.epoch;
    // Ada's page: its socket (owned by the shell under parent-fetch) goes silent. Nothing that it sends arrives, and nothing says so.
    await a.eval(`(WebSocket.prototype.send = function () {}, true)`);
    await a.frame(`(WebSocket.prototype.send = function () {}, true)`);
    await a.type(" unsent");
    await s.halt("SIGKILL");
    rmSync(join(s.state, "v3"), { recursive: true, force: true });
    await until(
      async () => !cy.connected && (await b.eval<boolean>("!ergaPage.room.connected")),
      5000,
      "Bo's page and the third person see that the server is gone"
    );
    cy.insertAfter("<h1>", "LOST ");
    await b.clickEnd("h1");
    await b.type(" lost");
    await expect
      .poll(async () => [await a.textOf("h1"), await b.textOf("h1")])
      .toEqual(["Launch notes offline, twice unsent", "Launch notes offline, twice lost"]);
  });

  test("the server starts again from the files: a replica of the old history is refused, the pages load again, and each typed character arrives one time", {
    timeout: START_MS,
  }, async () => {
    await s.start();
    await until(() => cy.refused, 10_000, "the room refuses the third person's old replica");
    const eve = await people.join(room, "Eve");
    expect(eve.epoch).not.toBe(epoch);
    expect(eve.str()).toContain("<h1>UNSAVED JUST-IN-TIME Launch notes</h1>");
    const typed = /^Launch notes offline, twice( unsent lost| lost unsent)$/;
    const heads = async () => [await a.textOf("h1").catch(() => ""), await b.textOf("h1").catch(() => "")];
    await until(
      async () => (await heads()).every((h) => typed.test(h)),
      15_000,
      "both pages, loaded again, show what both people typed",
      heads
    );
    await a.loaded();
    await b.loaded();
    const source = await a.source();
    expect(await b.source()).toBe(source);
    expect(
      [source.split("<h1>").length, source.split(" unsent").length, source.split(" lost").length],
      "one heading, and each person's text one time"
    ).toEqual([2, 2, 2]);
    expect(await a.eval<boolean>(`document.getElementById("welcome").hidden`)).toBe(true);
    // (No check of the pages' errors here. The storage is gone, and the dev server links the folders to new documents
    // as it starts: a page that loads again in that moment gets a 404 or a 500 one time, and loads again.)
    people.leave();
    await b.page.close();
  });
});
