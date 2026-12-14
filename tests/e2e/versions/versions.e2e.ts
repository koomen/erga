// A document's versions, in the editor's settings: what cuts one (an agent's turn, a pause in a person's edits, a
// restore), the list that follows them live, Restore with its Undo, what a viewer may not do, the list of ten with
// its older versions, errors in place, the sheet on a phone, the Publishing section with Publish, which no new version
// presses by itself, and the published version shown apart when it is old.
//
// The page of the document says which draft it is ("Draft A", "Draft B"...): each check reads the draft that it
// expects. Only two versions wait for a person's edits to pause (SHORT.idle), and one for the pause in an agent's
// turn: restores make the others, with no wait.
//
// R1, budget 8 s (tests/e2e/budget.ts). The risk it covers: A version is not cut; Restore gives the wrong text; a
// document publishes by itself.
import { expect, journey, servers, SHORT, test, until, type Page, type Tab } from "../helpers/fixtures";
import { hold, type Hold } from "../helpers/hold";
import { runTool } from "../helpers/tools";
import {
  draftDoc,
  front,
  publishingOf,
  openDocEditor,
  PHONE,
  scripted,
  served,
  settings,
  unique,
  versionsOf,
  WIDE,
  type Settings,
} from "./versions";

const s = await servers.main();

/** A scripted step: an edit of the page's file, exact text to new text. */
const edit = (oldText: string, newText: string) => ({ tool: "edit", args: { path: "index.html", edits: [{ oldText, newText }] } });
/** A version's Restore button, in the list. */
const restoreOf = (n: number) => `#ds-list li[data-n="${n}"] .ds-restore`;

journey("versions in the editor's settings", () => {
  let st: Settings;
  /** The document's id and address. */
  let id = "";
  let address = "";
  /** The page's text at version 14, the agent's. */
  let byAgent = "";
  /** Bo's tab: an editor of the document at first, then someone who may only view. */
  let reader: Page;
  const bo = unique("bo");
  const asBo = { user: bo };
  const share = async (role: string) =>
    expect((await runTool(s.root, "share_document", { document: id, login: bo, role })).error).toBeUndefined();
  /** Bo comes to the document now (their tab loads again): what the viewer shows as the draft. */
  const readerSees = async (draft: string) => {
    await reader.reload();
    const shown = () =>
      reader
        .frameLocator("#frame")
        .locator("#draft")
        .textContent({ timeout: 500 })
        .catch(() => "");
    await until(async () => (await shown()) == draft, 5_000, `the viewer shows "${draft}"`, shown);
  };
  const current = async () => (await versionsOf(s, id)).current.n;
  const restore = (version: string, as = {}) =>
    runTool<{ current: { id: string; n: number } }>(s.root, "restore_version", { document: id, version }, as);
  const blue = () => st.eval<boolean>(`document.getElementById("ds-publish").classList.contains("newer")`);
  /** The Erga domain's name on this server. */
  const erga = s ? new URL(s.root).host : "";
  const histError = () => st.text("#ds-hist-error");
  /** From now on, the tab's requests that match fail as if the network were down. */
  let cut: Hold | null = null;
  const down = async (tab: Tab, pattern: RegExp) => {
    await cut?.end();
    cut = await hold(tab.page, { url: pattern }, { each: "fail" });
  };
  /** The network is back; the errors that the browser logged for it are not the page's. */
  const up = async (tab: Tab) => {
    await cut?.end();
    cut = null;
    const other = tab.errors.filter((e) => !/ERR_INTERNET_DISCONNECTED|Failed to fetch|Failed to load resource/.test(e));
    tab.errors.splice(0, tab.errors.length, ...other);
    expect(other).toEqual([]);
  };
  /** Types a new draft letter in the page (the popover closes first: a click on the page closes it). */
  const typeDraft = async (n: string) => {
    await st.close();
    await st.ed.clickEnd("#draft");
    await st.ed.idle();
    await st.ed.press("Backspace");
    await st.ed.type(n);
    await expect.poll(() => st.draft()).toBe(`Draft ${n}`);
  };

  // The journey publishes its document to the Erga domain for a while: the default homepage gets it back, also when a step fails.
  test.afterAll(async () => {
    await runTool(s.root, "set_publishing", { document: "/_home", domain: erga, replace: true });
    await runTool(s.root, "publish_document", { document: "/_home" });
  });

  test("the popover hangs from the gear, with the latest ten versions of twelve", async ({ tab }) => {
    // Twelve versions with no wait: the first, one by an agent's turn (draft B), and ten restores of the two in turn.
    ({ id, address } = await draftDoc(s, unique("Field notes ")));
    expect((await scripted(s, id, [edit("Draft A", "Draft B"), { text: "Done." }])).ok).toBe(true);
    await until(async () => (await current()) == 2, 5_000, "the agent's turn is version 2");
    for (let n = 3; n <= 12; n++) expect((await restore(n % 2 ? "v1" : "v2")).result?.current.n).toBe(n);
    tab.strict = true;
    st = await openDocEditor(tab.page, s, address); // the editor's one page load
    const gear = (await st.steadyRect("#btn-settings"))!;
    await st.open();
    const pop = (await st.rect("#doc-settings"))!;
    expect(pop.top).toBeGreaterThan(gear.bottom);
    expect(pop.top - gear.bottom).toBeLessThan(20);
    expect(Math.abs(pop.right - gear.right)).toBeLessThan(24);
    expect(await st.attr("#btn-settings", "aria-expanded")).toBe("true");
    // Not published: no version has the tag.
    expect(await st.eval<boolean>(`!!document.querySelector("#ds-mode, #ds-pick, #ds-explain")`)).toBe(false);
    const rows = await st.rows();
    expect(rows).toHaveLength(10);
    expect(rows[0]).toMatch(/^v12 ?Restored version 2.*tester$/);
    expect(rows.join(" ")).not.toMatch(/Published|Current/);
    expect(await st.text("#ds-total")).toBe("12 in all");
    expect(await st.text("#ds-foot-text")).toBe("The latest 10 of 12.");
    expect(await st.draft()).toBe("Draft B");
  });

  test("errors show in the settings, in plain words: a restore and the older versions that the server does not give", async ({ tab }) => {
    await down(tab, /\/api\/tools\/restore_version/);
    // Restore shows on the row under the pointer, and takes a press only then. On a slow machine the list still moves
    // after it looked steady: the pointer goes to the row where it is now, until its Restore takes a press. The row is
    // scrolled into the sheet first, as a person would: at the sheet's foot its middle can be the sheet's own edge
    // (2026-12-11, two gates: the pointer was on #doc-settings, 1 px below the row's part that shows).
    await until(
      async () => {
        await st.eval(`document.querySelector('#ds-list li[data-n="8"]')?.scrollIntoView({ block: "center" })`);
        const row = await st.rect(`#ds-list li[data-n="8"]`);
        if (row) await tab.page.mouse.move(row.left + 60, row.y);
        return st.eval<boolean>(`getComputedStyle(document.querySelector(${JSON.stringify(restoreOf(8))})).pointerEvents == "auto"`);
      },
      5_000,
      "the pointer on version 8's row shows its Restore"
    );
    await st.clickOn(restoreOf(8));
    await until(
      async () => /^Couldn't restore version 8: Couldn't reach the server/.test(await histError()),
      5_000,
      "the restore's error shows",
      histError
    );
    expect(await current()).toBe(12);
    await down(tab, /\/api\/tools\/versions/);
    await st.clickOn("#ds-older");
    await until(
      async () => /^Couldn't load older versions: Couldn't reach the server/.test(await histError()),
      5_000,
      "the older versions' error shows",
      histError
    );
    await up(tab);
  });

  test("Show older versions loads the rest; Escape, Enter on the gear and a click on the page close and open the popover", async ({
    tab,
  }) => {
    await st.clickOn("#ds-older");
    await until(async () => (await st.listed()).length == 12, 5_000, "the older versions load");
    expect(await st.listed()).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(await st.eval<boolean>(`document.getElementById("ds-foot").hidden`)).toBe(true);
    await tab.page.keyboard.press("Escape");
    await until(async () => !(await st.isOpen()), 5_000, "Escape closes it");
    expect(await st.focused()).toBe("btn-settings");
    await tab.page.keyboard.press("Enter");
    await until(() => st.isOpen(), 5_000, "Enter opens it");
    // A click into the page closes it.
    await tab.page.mouse.click(300, 500);
    await until(async () => !(await st.isOpen()), 5_000, "a click on the page closes it");
  });

  test("a new version that the closed settings can't read: they say so when they open", async ({ tab }) => {
    await down(tab, /\/api\/tools\/versions/);
    expect((await restore("v1")).result?.current.n).toBe(13);
    await st.clickOn("#btn-settings");
    await until(
      async () => /^Couldn't refresh the versions: Couldn't reach the server/.test(await histError()),
      5_000,
      "the refresh's error shows",
      histError
    );
    await up(tab);
  });

  test("an agent's turn is one version by the agent, though it pauses longer than the idle time; the open list gets it, then its description", async () => {
    // The settings are open, with the list that could not be read again: 12 is its newest version.
    expect((await st.listed())[0]).toBe(12);
    const sent = await scripted(s, id, [
      edit("Draft A", "Draft C"),
      { delay: SHORT.idle * 1.6, ...edit("says which draft", "still says which draft") },
      { text: "Done." },
    ]);
    expect(sent.ok).toBe(true);
    // The first edit shows on the page at once. A cut in the pause would come before the turn ends, as version 14 of 15.
    await expect.poll(() => st.draft()).toBe("Draft C");
    await until(async () => (await st.listed())[0] > 12, SHORT.idle * 5, "the list gets the agent's version");
    expect(await st.listed()).toEqual([14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    const state = await versionsOf(s, id);
    expect(state.total).toBe(14);
    expect(state.current.authors.some((a) => a.endsWith("agent"))).toBe(true);
    byAgent = await served(s, id);
    expect(byAgent).toContain("still says which draft");
    // The new row, and then its description.
    await until(async () => /^v14 ?Edited index\.html/.test((await st.rows())[0]), 5_000, "the version's description shows", st.rows);
  });

  test("someone whose right to edit goes while their editor is open: no versions, a line that says why, and nothing to press", async ({
    tab,
  }) => {
    await share("editor");
    reader = await tab.page.context().newPage();
    const theirs = await openDocEditor(reader, s, address, bo);
    await theirs.open();
    await until(
      async () => (await theirs.listed()).join() == "14,13,12,11,10,9,8,7,6,5",
      5_000,
      "Bo's list has the latest ten",
      theirs.listed
    );
    await theirs.close();
    await share("viewer");
    await theirs.open(false);
    // The versions are for those who may edit: the list they had goes, and the settings say why.
    await until(
      async () =>
        (await theirs.text("#ds-hist-error")) == "Couldn't load the versions: Only people who can edit a document read its versions.",
      5_000,
      "the settings say why"
    );
    expect(await theirs.listed()).toEqual([]);
    expect(await theirs.eval<boolean>(`!!document.querySelector("#ds-list .ds-restore")`)).toBe(false);
    // Publishing is for those who may edit too: it goes when the settings read the document again.
    await until(() => theirs.eval<boolean>(`document.getElementById("ds-pub").hidden`), 5_000, "the Publishing section goes");
  });

  test("a viewer at the editor's address gets the viewer, with the document as it is; the tools give them no versions, no restore and no publish", async () => {
    await readerSees("Draft C");
    expect(new URL(reader.url()).search).toContain("edit");
    expect(await settings(reader).rect("#btn-settings")).toBeNull();
    const versions = await runTool(s.root, "versions", { document: id }, asBo);
    expect([versions.status, versions.error]).toEqual([403, "Only people who can edit a document read its versions."]);
    expect((await restore("v1", asBo)).status).toBe(403);
    expect((await runTool(s.root, "publish_document", { document: id }, asBo)).status).toBe(403);
  });

  test("a person's edits are a version once they pause; a viewer who comes before sees them; the list has the version with its description", async () => {
    await typeDraft("D");
    // Viewers see the document as it is, whatever its versions.
    await readerSees("Draft D");
    await until(async () => (await current()) == 15, SHORT.idle * 5, "the edit is a version");
    await st.open();
    await until(async () => /^v15 ?Edited index\.html.*tester$/.test((await st.rows())[0]), 5_000, "the list has version 15", st.rows);
  });

  test("Restore shows on the row under the pointer and on focus, never on the current version; a copy becomes current, live in the editor and the room, and for a viewer; Undo puts the document back", async ({
    tab,
  }) => {
    const opacity = (sel: string) => st.eval<string>(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).opacity`);
    expect(await st.eval<boolean>(`!!document.querySelector(${JSON.stringify(restoreOf(15))})`)).toBe(false);
    expect(await opacity(restoreOf(14))).toBe("0");
    // The popover scrolls (the sections above can push the list below its fold): the row in view first.
    await st.eval(`document.querySelector('#ds-list li[data-n="14"]').scrollIntoView({ block: "nearest" })`);
    const row = (await st.steadyRect(`#ds-list li[data-n="14"]`))!;
    await tab.page.mouse.move(row.left + 60, row.y);
    expect(await opacity(restoreOf(14))).toBe("1");
    expect(await opacity(restoreOf(13))).toBe("0");
    await tab.page.mouse.move(300, 600);
    await tab.page.keyboard.press("Tab"); // a key first, so focus after it shows as keyboard focus
    await st.eval(`document.querySelector(${JSON.stringify(restoreOf(13))}).focus()`);
    expect(await opacity(restoreOf(13))).toBe("1");
    expect(await st.text(restoreOf(13))).toBe("Restore");
    await tab.page.keyboard.press("Enter");
    await until(async () => (await current()) == 16, 5_000, "the restore is version 16");
    await until(async () => /^v16 ?Restored version 13.*tester$/.test((await st.rows())[0]), 5_000, "the list has the restore", st.rows);
    await expect.poll(() => st.draft()).toBe("Draft A");
    expect(await served(s, id)).toContain("Draft A");
    await readerSees("Draft A");
    // "Restored v13. Undo": one click puts back the document as it was, as one more version.
    await until(async () => (await st.text("#ds-restored")) == "Restored v13. Undo", 5_000, "the note offers Undo");
    await st.clickOn("#ds-undo");
    await until(async () => (await current()) == 17, 5_000, "the undo is version 17");
    await expect.poll(() => st.draft()).toBe("Draft D");
    await until(() => st.eval<boolean>(`document.getElementById("ds-restored").hidden`), 5_000, "the note goes");
  });

  test("the restore tool: not for a viewer, not for a version that is not there; its answer is the new current version, by the person", async () => {
    expect((await restore("v14", asBo)).status).toBe(403);
    expect((await restore("v99")).status).toBe(404);
    const r = await restore("v14");
    expect(r.ok).toBe(true);
    expect(r.result!.current).toMatchObject({ n: 18, description: "Restored version 14", authors: ["tester"] });
    expect((await versionsOf(s, id)).current.id).toBe(r.result!.current.id);
    // The room has the old version's text, and so have the open editor and a viewer who comes now.
    expect(await served(s, id)).toBe(byAgent);
    await expect.poll(() => st.draft()).toBe("Draft C");
    await readerSees("Draft C");
  });

  test("on a phone, the top row fits, the settings are a sheet from the bottom, and the versions fit the screen", async ({ tab }) => {
    await tab.page.setViewportSize(PHONE);
    expect(
      await st.eval<number>(`document.querySelector(".chrome-top").scrollWidth - document.querySelector(".chrome-top").clientWidth`)
    ).toBeLessThanOrEqual(0);
    await st.open();
    const [vw, vh] = await st.eval<[number, number]>("[innerWidth, innerHeight]");
    // It slides up.
    await until(async () => Math.round((await st.rect("#doc-settings"))!.bottom) == vh, 5_000, "the sheet is up");
    const sheet = (await st.rect("#doc-settings"))!;
    expect(sheet.left).toBe(0);
    expect(Math.round(sheet.w)).toBe(vw);
    const row = (await st.rect("#ds-list li[data-n]"))!;
    expect(row.left >= 0 && row.right <= vw && row.top >= 0 && row.bottom <= vh).toBe(true);
    expect(
      await st.eval<number>(`document.getElementById("doc-settings").scrollWidth - document.getElementById("doc-settings").clientWidth`)
    ).toBeLessThanOrEqual(0);
    await st.close();
    await tab.page.setViewportSize(WIDE);
  });

  test("Publishing says Not published; an admin links the document to the Erga domain, and the open settings hear of it; nothing is live until Publish", async () => {
    await st.open();
    // Not published: the section says so, and no switch anywhere.
    expect(await st.text("#ds-pub-name")).toBe("Not published");
    expect(await st.text("#ds-status")).toBe("Choose a domain to publish");
    expect(await st.eval<boolean>(`!!document.querySelector("#doc-settings [role=switch]")`)).toBe(false);
    // An admin links it in the default homepage's place (set_publishing, as "Publish to" does after its question): the
    // open settings hear of it. The default homepage serves on.
    expect((await runTool(s.root, "set_publishing", { document: id, domain: erga, replace: true })).error).toBeUndefined();
    await until(async () => (await st.text("#ds-pub-name")) == erga, 5_000, "the settings name the domain");
    expect(await st.text("#ds-status")).toBe("Not published yet");
    expect(await blue()).toBe(true);
    expect(await front(s)).not.toContain("Draft C");
    // Publish: the document is live.
    await st.clickOn("#ds-publish");
    await until(async () => /^Published .*· version 18$/.test(await st.text("#ds-status")), 5_000, "the first publish is done");
    expect(await front(s)).toContain("Draft C");
    expect(await blue()).toBe(false);
    expect(await st.text("#ds-publish")).toBe("Publish");
  });

  test("a new version never publishes by itself: Publish turns blue, its tip says that the live site is older, and Publish publishes the document", async () => {
    // An edit: once it is a version, the settings say that the live site is older, and nothing publishes.
    await typeDraft("E");
    await until(async () => (await current()) == 19, SHORT.idle * 5, "the edit is a version");
    await st.open();
    await until(
      async () => (await st.attr("#ds-publish", "data-tip")) == "The document is at version 19: the live site is older.",
      5_000,
      "the tip says so"
    );
    expect(await blue()).toBe(true);
    expect(await st.text("#ds-status")).toMatch(/^Published .*· version 18$/);
    expect((await publishingOf(s, id)).version).toBe(18);
    expect(await front(s)).toContain("Draft C");
    // Publish: the button is locked while the publish runs, and then the live site is the document.
    await st.watchStatus();
    await st.clickOn("#ds-publish");
    await until(
      async () => /^Published .*· version 19$/.test(await st.text("#ds-status")) && (await st.seen()).length >= 2,
      5_000,
      "the publish is done",
      st.seen
    );
    expect(await st.lockedWhilePublishing()).toBe(true);
    expect(await blue()).toBe(false);
    expect(await front(s)).toContain("Draft E");
  });

  // Was a bug (a release run on GitHub): the settings read the document again as a publish began, and the answer, which
  // was from before it, said "Published" while the publish still ran: the site was the one before.
  test("Publish with an edit that no version has yet publishes the document as it is, at once; a read of the document that answers while the publish runs changes nothing", async ({
    tab,
  }) => {
    // A read that the tab asks before the publish (another publish, by the tool, tells it to), and that waits.
    const reads = await hold(tab.page, { url: /\/api\/tools\/ls\b/ });
    expect((await runTool(s.root, "publish_document", { document: id })).error).toBeUndefined();
    await until(async () => (await reads.waiting()) > 0, 5_000, "the settings read the document again");
    const before = (await runTool(s.root, "ls", { document: id })).result;
    await typeDraft("F");
    await st.open();
    await st.watchStatus();
    // The publish begins, and waits too: the read's answer comes first, with what held before.
    const publishes = await hold(tab.page, { url: /\/api\/tools\/publish_document\b/ });
    await st.clickOn("#ds-publish");
    await until(async () => (await publishes.waiting()) > 0, 5_000, "the publish is asked");
    while (await reads.waiting()) await reads.answer(200, { ok: true, result: before });
    await reads.end();
    await publishes.end();
    await until(
      async () => (await st.seen()).length >= 2 && (await st.text("#ds-status")).startsWith("Published "),
      5_000,
      "the publish is done",
      st.seen
    );
    expect(await st.publishedWhenDone(), `no "Published" while the publish ran: ${(await st.seen()).join(", ")}`).toBe(true);
    expect(await front(s)).toContain("Draft F");
  });

  test("a published version older than the latest ten shows apart: the latest five, a gap, then five with it third; Show older versions goes on below it; a publish takes the gap away", async ({
    tab,
  }) => {
    const published = (await publishingOf(s, id)).version!;
    // Sixteen more versions, none published: restores of two old versions in turn (the first one takes the typed edit with it).
    let at = 0;
    for (let i = 0; at < published + 16; i++) at = (await restore(i % 2 ? "v2" : "v1")).result!.current.n;
    expect(at).toBe(published + 16);
    // The settings read the versions afresh: the page loads again (a tab that has listed them keeps them all).
    st = await openDocEditor(tab.page, s, address);
    await st.open();
    const around = [published + 2, published + 1, published, published - 1, published - 2];
    await expect.poll(() => st.listed()).toEqual([at, at - 1, at - 2, at - 3, at - 4, ...around]);
    const r = await st.rows();
    expect(r[5]).toBe("… 9 more");
    expect(r[8].startsWith(`v${published}`)).toBe(true);
    expect(r[8]).toContain("Published");
    expect(r.filter((x) => x.includes("Published"))).toHaveLength(1);
    expect(await st.text("#ds-foot-text")).toBe(`10 of ${at}.`);
    await st.clickOn("#ds-older");
    const below = Array.from({ length: 10 }, (_, i) => published - 3 - i);
    await expect.poll(() => st.listed()).toEqual([at, at - 1, at - 2, at - 3, at - 4, ...around, ...below]);
    // Publish: the published version is the latest, in the list, with no gap.
    await st.clickOn("#ds-publish");
    await expect.poll(() => st.text("#ds-status")).toMatch(new RegExp(`^Published .*· version ${at}$`));
    await expect.poll(async () => (await st.rows())[0]).toContain("Published");
    expect((await st.rows()).some((x) => x.startsWith("…"))).toBe(false);
  });

  test("a passage from an earlier version goes at the cursor, and Undo removes only the insertion", async () => {
    await st.close();
    const before = await st.draft();
    await st.ed.clickEnd("#draft");
    await st.open();
    const row = st.page.locator("#ds-list li").nth(1);
    await row.hover();
    await row.getByRole("button", { name: /Get text/ }).click({ timeout: 2000 });
    const field = st.page.getByRole("textbox", { name: "Earlier text" });
    await expect.poll(() => field.inputValue({ timeout: 1500 })).toContain("Each version");
    await field.dblclick({ position: { x: 19, y: 18 } });
    const selected = await field.evaluate((e) => {
      const el = e as HTMLTextAreaElement;
      return el.value.slice(el.selectionStart, el.selectionEnd);
    });
    expect(selected.trim()).toBe("Field");
    await st.page.getByRole("button", { name: "Insert selection at cursor" }).click();
    await expect.poll(() => st.draft()).toBe(before + selected);
    await st.ed.press("ControlOrMeta+z");
    await expect.poll(() => st.draft()).toBe(before);
  });
});
