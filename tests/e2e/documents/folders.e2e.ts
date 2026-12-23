// Folders on the documents page (/documents): a person names a folder, puts documents in it by a row's Move menu and by
// dragging, opens and closes it, finds its documents, renames and deletes it; shares it, and the people it is shared
// with have each document in it for as long as it is there. An agent does the same with its tools, and the open list
// follows. Every row has an icon: the document's own, else its template's.
//
// A fresh person's journey: the list holds only its own rows.
//
// D3, budget 8 s (tests/e2e/budget.ts; new with folders, 2026-12-22: the suite's whole budget grew by as much). The
// risk it covers: A person cannot file a document or find it again; a shared folder gives a document to the wrong
// people, or keeps giving it after it is taken out.
import { expect, journey, servers, agentClosed, test, type Page } from "../helpers/fixtures";
import { clickOn } from "../helpers/press";
import { person, quietLogin, type Agent, type Person } from "./people";

const s = await servers.main();

/**
 * The list as the person sees it, a row a line: a part's heading ("# Folders"), a folder ("> Plans: 1 document" closed,
 * "v" open), a document (two spaces in, under its folder), and a folder's own lines.
 */
const shown = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("ol.rows > li")]
      .filter((li) => li.checkVisibility())
      .map((li) =>
        li.matches(".group")
          ? `# ${li.innerText}`
          : li.matches(".folder")
            ? `${li.querySelector("button.doc")?.getAttribute("aria-expanded") == "true" ? "v" : ">"} ${li.querySelector<HTMLElement>(".title")?.innerText ?? "(naming)"}: ${li.querySelector<HTMLElement>(".note")?.innerText ?? ""}`
            : li.matches(".sub")
              ? `  (${li.innerText.trim()})`
              : `${li.matches(".in") ? "  " : ""}${li.querySelector<HTMLElement>(".title")!.innerText}`
      )
      .join("\n")
  );
/** The page's own questions and warnings (confirm, alert): kept in the page, a question answered yes. */
const dialogs = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { said: string[] };
    w.said = [];
    window.confirm = (q) => (w.said.push(String(q)), true);
    window.alert = (m) => void w.said.push(String(m));
  });
const said = (page: Page) => page.evaluate(() => (window as unknown as { said: string[] }).said.splice(0));
/** Move's menu, as it shows: each item, with its mark. */
const menu = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>(".et-menu > *")].map((e) =>
      e.tagName == "HR" ? "-" : e.innerText.replace(/\s+/g, " ").trim()
    )
  );
/** Chooses an item of the open menu by its name, with the keys: the arrows to it, then Enter. */
async function choose(page: Page, item: string) {
  const names = () =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.et-menu [role="menuitem"]')].map((b) => b.querySelector("span")!.innerText)
    );
  await expect.poll(names).toContain(item);
  for (let i = (await names()).indexOf(item); i > 0; i--) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
}

journey("a person's folders", () => {
  let page: Page, p: Person, bo: Person, agent: Agent;
  const id: Record<string, string> = {};
  const rowOf = (title: string) => `li[data-live="doc:${id[title]}"]`;
  /** Opens a row's Move menu and chooses an item by its name. */
  async function moveTo(title: string, item: string) {
    await clickOn(page, `${rowOf(title)} button.file`);
    await choose(page, item);
  }
  const make = async (title: string, args: Record<string, unknown> = {}) => {
    const made = await agent<{ id: string }>("create_document", { title, ...args });
    expect(made.error).toBe("");
    id[title] = made.data.id;
  };
  /** Bo's list, as their agent's list_documents gives it: each document's title with its folder's name, and the folders. */
  const bos = async () => {
    const r = (
      await bo.tool<{ documents: { title: string; folder?: string }[]; folders?: { name: string; role: string }[] }>("list_documents")
    ).result!;
    return {
      documents: r.documents.map((d) => `${d.title}${d.folder ? ` in ${d.folder}` : ""}`).sort(),
      folders: (r.folders ?? []).map((f) => `${f.name}: ${f.role}`),
    };
  };

  test("+ Folder names a folder on the list, and refuses a name that is taken where it is typed; a row's Move menu puts a document in it; it opens and closes", async ({
    tab,
  }) => {
    page = tab.page;
    tab.strict = true;
    [p, bo] = await Promise.all([person(s, quietLogin()), person(s)]);
    agent = await p.agent();
    await make("Budget");
    await make("Plan");
    await make("Notes");
    await page.setViewportSize({ width: 1280, height: 800 });
    await agentClosed(page);
    await page.goto(p.signIn());
    await dialogs(page);
    // No folder yet: the list as it was, with no headings.
    expect(await shown(page)).toBe("Notes\nPlan\nBudget");

    await clickOn(page, "button.new-folder");
    await page.keyboard.type("  Plans ");
    await page.keyboard.press("Enter");
    await expect.poll(() => shown(page)).toBe("# Folders\n> Plans: 0 documents\n# Documents\nNotes\nPlan\nBudget");
    // The same name, whatever its capitals: refused on the row, and the name stays to be changed. Escape drops it.
    await clickOn(page, "button.new-folder");
    await page.keyboard.type("plans");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.textContent(".naming-error")).toBe("You already have a folder named “Plans”.");
    expect(await page.inputValue("input.naming")).toBe("plans");
    // (The refusal is the browser's one error line.)
    expect(tab.errors.splice(0).length).toBe(1);
    await page.keyboard.press("Escape");
    expect(await page.locator("input.naming").count()).toBe(0);

    // Move's menu: the folders, and New folder. The document goes under its folder, which is closed: it says how many.
    await clickOn(page, `${rowOf("Plan")} button.file`);
    await expect.poll(() => menu(page)).toEqual(["Move to", "Plans", "-", "New folder…"]);
    await choose(page, "Plans");
    await expect.poll(() => shown(page)).toBe("# Folders\n> Plans: 1 document\n# Documents\nNotes\nBudget");
    expect(await page.textContent("#documents-count")).toBe("3 documents");
    // Its name opens it, and closes it. Every name starts on one line; a folder's documents are one step in.
    await clickOn(page, `li.folder button.doc`);
    await expect.poll(() => shown(page)).toBe("# Folders\nv Plans: 1 document\n  Plan\n# Documents\nNotes\nBudget");
    const left = (sel: string) => page.evaluate((q) => Math.round(document.querySelector(q)!.getBoundingClientRect().left), sel);
    const [folder, inside, loose] = [
      await left("li.folder .title"),
      await left(`${rowOf("Plan")} .title`),
      await left(`${rowOf("Notes")} .title`),
    ];
    expect([loose - folder, inside - folder]).toEqual([0, 27]);
    // Open, its menu checks where the document is, and offers the way out.
    await clickOn(page, `${rowOf("Plan")} button.file`);
    await expect.poll(() => menu(page)).toEqual(["Move to", "Plans", "Documents no folder", "-", "New folder…"]);
    expect(await page.getAttribute('.et-menu [aria-current="true"]', "role")).toBe("menuitem");
    await page.keyboard.press("Escape");
    await clickOn(page, `li.folder button.twist`);
    await expect.poll(() => shown(page)).toBe("# Folders\n> Plans: 1 document\n# Documents\nNotes\nBudget");
    // (Open stays open for the next visit.)
    await clickOn(page, `li.folder button.doc`);
    await page.reload();
    await dialogs(page);
    expect(await shown(page)).toBe("# Folders\nv Plans: 1 document\n  Plan\n# Documents\nNotes\nBudget");
  });

  test("a document is dragged onto a folder, and out of it onto the page; an agent files documents by a folder's name, and a long folder shows its latest ten, then all; Find shows a folder's documents by its name", async () => {
    await page.dragAndDrop(`${rowOf("Budget")} .title`, `li.folder .title`);
    await expect.poll(() => shown(page)).toBe("# Folders\nv Plans: 2 documents\n  Plan\n  Budget\n# Documents\nNotes");
    // (The picture that follows the pointer was the row alone, and nothing stays marked.)
    expect(await page.locator(".lifting, .dragging, .drop").count()).toBe(0);
    await page.dragAndDrop(`${rowOf("Budget")} .title`, "main h1");
    await expect.poll(() => shown(page)).toBe("# Folders\nv Plans: 1 document\n  Plan\n# Documents\nNotes\nBudget");

    // An agent: move_document makes the folder that its name names, and the open list follows.
    const weeks = Array.from({ length: 13 }, (_, i) => `Week ${String(i + 1).padStart(2, "0")}`);
    for (const w of weeks) await make(w);
    for (const w of weeks) expect((await agent("move_document", { document: id[w], folder: "Weekly" })).error).toBe("");
    const closed = "# Folders\nv Plans: 1 document\n  Plan\n> Weekly: 13 documents\n# Documents\nNotes\nBudget";
    // (A move names where to: with no folder it is refused, and takes nothing out of one.)
    expect((await agent("move_document", { document: id.Plan })).error).toBe('Give the folder ("": out of its folder), or take_out.');
    const inWeekly = await agent<{ documents: { title: string }[] }>("list_documents", { folder: "weekly" });
    expect(inWeekly.data.documents.map((d) => d.title).sort()).toEqual(weeks);
    await expect.poll(() => shown(page)).toBe(closed);
    await clickOn(page, `li.folder[data-name="Weekly"] button.doc`);
    const latest = weeks
      .slice(3)
      .reverse()
      .map((w) => `  ${w}`);
    const open = (rows: string[]) =>
      `# Folders\nv Plans: 1 document\n  Plan\nv Weekly: 13 documents\n${rows.join("\n")}\n# Documents\nNotes\nBudget`;
    await expect.poll(() => shown(page)).toBe(open([...latest, "  (Show all 13 documents)"]));
    await clickOn(page, "button.more-btn");
    await expect.poll(() => shown(page)).toBe(open(weeks.reverse().map((w) => `  ${w}`)));
    await clickOn(page, `li.folder[data-name="Weekly"] button.doc`);
    await expect.poll(() => shown(page)).toBe(closed);

    // Find: a folder's name finds its documents, each under its folder, which shows open; no other folder shows.
    await page.fill("input.find", "weekly 07");
    await expect.poll(() => shown(page)).toBe("# Folders\nv Weekly: 13 documents\n  Week 07");
    expect(await page.textContent("#documents-count")).toBe("1 of 16 documents");
    await page.fill("input.find", "");
    await expect.poll(() => shown(page)).toBe(closed);
    // Mine and Shared with me: only the folders that hold such a document.
    await clickOn(page, '.scope button[data-scope="shared"]');
    expect(await page.evaluate(() => document.querySelector<HTMLElement>("ol.rows")!.innerText.trim())).toBe("");
    await clickOn(page, '.scope button[data-scope="all"]');
  });

  test("a folder is renamed on its row and deleted after a question: its documents stay, in no folder", async () => {
    await clickOn(page, `li.folder[data-name="Weekly"] button.rename`);
    expect(await page.inputValue("input.naming")).toBe("Weekly");
    await page.keyboard.type("Archive of weeks");
    await page.keyboard.press("Enter");
    // (Its place is by its name, and its documents go with it.)
    await expect
      .poll(() => shown(page))
      .toBe("# Folders\n> Archive of weeks: 13 documents\nv Plans: 1 document\n  Plan\n# Documents\nNotes\nBudget");
    await clickOn(page, `li.folder[data-name="Archive of weeks"] button.delete`);
    await expect.poll(() => page.locator("li.folder[data-folder]").count()).toBe(1);
    expect(await said(page)).toEqual([
      "Delete the folder “Archive of weeks”? Its 13 documents stay in Documents, in no folder. No document is deleted.",
    ]);
    expect(await page.textContent("#documents-count")).toBe("16 documents");
  });

  test("a shared folder gives its people each document in it, beside the document's own shares: Share says which is which, a move into it asks first, and out of it the folder's part goes; a folder someone shares is left", async ({
    tab,
  }) => {
    const folders = async () => (await shown(page)).split("\n# Documents")[0];
    // Bo's memo is p's to view: it goes in a folder of p's own, and stops that folder's first share, which offers to
    // take it out.
    id.Memo = (await bo.tool<{ id: string }>("create_document", { title: "Memo" })).result!.id;
    await bo.share(id.Memo!, p.login, "viewer");
    expect((await agent("move_document", { document: id.Memo, folder: "Plans" })).error).toBe("");
    await expect.poll(folders).toBe("# Folders\nv Plans: 2 documents\n  Memo\n  Plan");
    // Share, on the folder's row: bo can edit. Bo's list has the folder and its document.
    await clickOn(page, `li.folder[data-name="Plans"] button.share-folder`);
    expect(await page.textContent("#share-folder h2")).toBe("Share the folder “Plans”");
    await page.keyboard.type(bo.login);
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.textContent("#share-folder .hint"))
      .toBe("“Memo” is not yours to share: take it out of “Plans” to share it.Take it out of the folder");
    expect(tab.errors.splice(0).length).toBe(1);
    await clickOn(page, "#share-folder .hint .offer");
    await expect.poll(() => page.locator("#share-folder .people li").count()).toBe(2);
    await clickOn(page, "#share-folder .done");
    await expect
      .poll(() => page.getAttribute(`li.folder[data-name="Plans"] .sh`, "aria-label"))
      .toBe(`Shared with ${bo.login}. Open Share for the folder Plans.`);
    await expect.poll(folders).toBe("# Folders\nv Plans: 1 document\n  Plan");
    expect(await bos()).toEqual({ documents: ["Memo", "Plan in Plans"], folders: ["Plans: editor"] });
    expect((await bo.tool("ls", { document: id.Plan })).result.canEdit).toBe(true);

    // A document's own Share, in the folder: its own shares, and apart from them what the folder gives, read only.
    await p.share(id.Plan, "cy", "viewer");
    await clickOn(page, `${rowOf("Plan")} button.sh`);
    await expect
      .poll(() =>
        page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>("#share :is(.share-part, .people li)")]
            .filter((e) => e.checkVisibility())
            .map((e) => e.innerText.replace(/\s+/g, " ").trim())
        )
      )
      .toEqual([
        "On this document",
        expect.stringContaining("Owner"),
        expect.stringMatching(/^C cy/),
        "From the folder “Plans” Change in the folder Take it out of the folder",
        `${bo.login[0]!.toUpperCase()} ${bo.login} Can edit`,
      ]);
    expect(await page.locator("#share .people.given :is(select, button)").count()).toBe(0);
    // (The folder's people change in the folder's own Share: the button opens it.)
    await clickOn(page, "#share .share-given .share-part button");
    await expect.poll(() => page.evaluate(() => [...document.querySelectorAll("dialog[open]")].map((d) => d.id))).toEqual(["share-folder"]);
    await clickOn(page, "#share-folder .done");

    // A move into the shared folder says who gets the document, and asks first.
    await moveTo("Notes", "Plans");
    await expect.poll(folders).toBe("# Folders\nv Plans: 2 documents\n  Notes\n  Plan");
    expect(await said(page)).toEqual([
      `Move “Notes” into the shared folder “Plans”? It will be shared with ${bo.login} for as long as it is in “Plans”.`,
    ]);
    expect((await bos()).documents).toEqual(["Memo", "Notes in Plans", "Plan in Plans"]);
    // Out again: bo has it no more.
    await moveTo("Notes", "Documents");
    await expect.poll(async () => (await bos()).documents).toEqual(["Memo", "Plan in Plans"]);
    expect(await said(page)).toEqual([
      `Move “Notes” out of the shared folder “Plans”? ${bo.login} will no longer have it through the folder “Plans”.`,
    ]);
    // The plan's own Share takes it out of the folder, as it ends any share: bo, who opened it a moment ago, has it
    // no more, and cy keeps the plan's own share.
    expect(await bo.exists(id.Plan!)).toBe(true);
    await clickOn(page, `${rowOf("Plan")} button.sh`);
    await clickOn(page, "#share .share-given .share-part button + button");
    await expect.poll(() => bo.exists(id.Plan!)).toBe(false);
    expect(await said(page)).toEqual([
      `Take this document out of the folder “Plans”? ${bo.login} will no longer have it through the folder.`,
    ]);
    await expect.poll(() => page.locator("#share .share-given").isVisible()).toBe(false);
    await clickOn(page, "#share .done");
    await expect
      .poll(folders)
      .toBe("# Folders\nv Plans: 0 documents\n  (No documents in this folder. Drag one here, or use a row’s Move button.)");
    // A drop on an empty folder's line goes in the folder; into a shared one it asks first, as Move does.
    await page.dragAndDrop(`${rowOf("Notes")} .title`, "li.sub[data-of]");
    await expect.poll(folders).toBe("# Folders\nv Plans: 1 document\n  Notes");
    expect(await said(page)).toEqual([
      `Move “Notes” into the shared folder “Plans”? It will be shared with ${bo.login} for as long as it is in “Plans”.`,
    ]);
    const access = (await p.tool("ls", { document: id.Plan })).result.access;
    expect([access.permissions.map((x: { login: string }) => x.login).sort(), access.folder]).toEqual([["cy", p.login].sort(), undefined]);
    // The folder's Share: a person's role changes in its menu, and × stops sharing. Shared with nobody, the folder is
    // on nobody else's list.
    await clickOn(page, `li.folder[data-name="Plans"] button.share-folder`);
    await page.selectOption("#share-folder .people select", "viewer");
    await expect.poll(async () => (await bos()).folders).toEqual(["Plans: viewer"]);
    await clickOn(page, "#share-folder .people button.act");
    await expect.poll(() => page.locator("#share-folder .people li").count()).toBe(1);
    await clickOn(page, "#share-folder .done");
    await expect
      .poll(() => page.getAttribute(`li.folder[data-name="Plans"] .sh`, "aria-label"))
      .toBe("Private: only you. Share the folder Plans");
    expect(await bos()).toEqual({ documents: ["Memo"], folders: [] });

    // A folder that bo shares with p: its row says whose it is and who has it, and Leave takes it off p's list.
    expect((await bo.tool("move_document", { document: id.Memo, folder: "Team" })).status).toBe(200);
    expect((await bo.tool("share_folder", { folder: "Team", login: p.login, role: "viewer" })).status).toBe(200);
    await expect.poll(async () => (await folders()).split("\n").at(-1)).toBe(`> Team: ${bo.login}’s · 1 document`);
    await clickOn(page, `li.folder[data-name="Team"] button.who`);
    expect(await page.evaluate(() => document.querySelector<HTMLElement>("#who-has[open]")!.innerText.replace(/\s+/g, " "))).toContain(
      `Who has the folder “Team” W ${bo.login} Owner W ${p.login}you Can view Only ${bo.login} can change who this folder is shared with.`
    );
    await clickOn(page, "#who-has .done");
    await clickOn(page, `li.folder[data-name="Team"] button.leave`);
    await expect.poll(() => page.locator("li.folder[data-folder]").count()).toBe(1);
    expect(await said(page)).toEqual([
      "Leave the folder “Team”? You will no longer see it. The document in it that you have without the folder stays on your list.",
    ]);
    expect((await bo.tool<{ folders: { people: unknown[] }[] }>("list_documents")).result!.folders).toMatchObject([
      { name: "Team", people: [] },
    ]);

    // Bo, an editor of p's notes, files them in his folder, which gives them to dee. P lets no editor share them: they
    // leave bo's folder, and dee, who opened them a moment ago, has them no more.
    const dee = await person(s);
    await p.share(id.Notes!, bo.login, "editor");
    expect((await bo.tool("share_folder", { folder: "Team", login: dee.login, role: "viewer" })).status).toBe(200);
    expect((await bo.tool("move_document", { document: id.Notes, folder: "Team" })).status).toBe(200);
    expect(await dee.exists(id.Notes!)).toBe(true);
    expect((await p.tool("share_document", { document: id.Notes, editors_share: false })).status).toBe(200);
    expect(await dee.exists(id.Notes!)).toBe(false);
  });

  test("every row has an icon before its name: the document's own picture, else its template's drawing; on a phone, Archive is in Move's menu", async () => {
    const dot =
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8'%3E%3Ccircle cx='4' cy='4' r='4'/%3E%3C/svg%3E";
    await make("Trip", {
      files: {
        "index.html": `<link rel="icon" href="pin.svg"><h1>Trip</h1>`,
        "pin.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>`,
      },
    });
    const icon = (title: string) =>
      page.evaluate(
        (q) => {
          const k = document.querySelector(q)!;
          const img = k.querySelector("img");
          return `${k.getAttribute("aria-label")}: ${img ? `${img.getAttribute("src")} ${img.complete && img.naturalWidth > 0 ? "shown" : "not shown"}` : `${k.querySelectorAll("svg > *").length} strokes`}`;
        },
        `${rowOf(title)} .kind`
      );
    await expect.poll(() => icon("Trip")).toBe(`Document: /d/${id.Trip}/doc/pin.svg shown`);
    // Its page's icon changes (an agent's edit; the settings' Icon does the same): the open list's row follows.
    expect((await agent("edit", { document: id.Trip, path: "index.html", edits: [{ oldText: "pin.svg", newText: dot }] })).error).toBe("");
    await expect.poll(() => icon("Trip")).toBe(`Document: ${dot} shown`);

    // Move's New folder… names a folder on the list, and the document goes in it.
    await moveTo("Trip", "New folder…");
    await page.keyboard.type("Trips");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.textContent('li.folder[data-name="Trips"] .n')).toBe("1 document");

    await page.setViewportSize({ width: 390, height: 800 });
    expect(await page.locator(`${rowOf("Budget")} button.move`).isVisible()).toBe(false);
    await clickOn(page, `${rowOf("Budget")} button.file`);
    await expect.poll(() => menu(page)).toEqual(["Move to", "Plans", "Trips", "-", "New folder…", "-", "Archive"]);
    await choose(page, "Archive");
    await expect.poll(() => page.locator(rowOf("Budget")).count()).toBe(0);
  });
});
