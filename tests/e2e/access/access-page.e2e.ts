// The Access page: what the admins let users share, and who can sign in.
//
// The admin's switch "Users can share via link", on a server of this file's own: it changes the whole server. A
// share with everyone on the server is apart from it: it opens for whoever is signed in, with the switch on or off,
// and there is none where anyone may sign in. One owner sharing with one reader is share.e2e.ts.
import { agentClosed, expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { deployHome } from "../helpers/server";
import { runTool } from "../helpers/tools";
import {
  editorUp,
  firstSignIn,
  getter,
  newDoc,
  share,
  shareButton,
  shareCard,
  signedOut,
  signedOutCookie,
  signIn,
  soon,
  unique,
  watchShare,
} from "./access";
import { clickOn } from "../helpers/press";
import { markOf } from "../helpers/save-mark";
import { hold } from "../helpers/hold";

const own = await servers.of("share");

journey("the Access page: users can share publicly, and who can sign in", () => {
  let page: Page;
  const root = own?.root;
  let open: Awaited<ReturnType<typeof newDoc>>, closed: Awaited<ReturnType<typeof newDoc>>;
  const cy = unique("cy");
  /** The Access page, where the test says yes to a question of the browser's own (a confirm), and keeps the question: the switches ask none. */
  const access = async () => {
    await page.goto(`${root}/admin/access`);
    await page.evaluate(() => {
      window.confirm = (question) => {
        document.body.dataset.asked = question;
        return true;
      };
    });
  };
  const asked = () => page.evaluate(() => document.body.dataset.asked ?? "");
  /** Someone not signed in asks for a page. */
  const stranger = async (path: string) =>
    (await fetch(root + path, { redirect: "manual", headers: { ...signedOut(own), Accept: "text/html" } })).status;
  /** Cy, signed in, who has only the link. */
  const signedIn = async (path: string) => (await fetch(`${root}${path}?user=${cy}`, { redirect: "manual" })).status;
  /** A document's row on Cy's list (/documents): none, or with or without an Archive of his. */
  const listed = async (d: { id: string }) => {
    const row = (await (await fetch(`${root}/documents?user=${cy}`)).text())
      .split(/<li[ >]/)
      .find((li) => li.includes(`data-live="doc:${d.id}"`));
    return row == null ? "no row" : row.includes('data-op="archive_document"') ? "row, archive" : "row";
  };
  const saved = (what: string) =>
    until(async () => (await markOf(page)) == "saved" && (await page.textContent("#public-hint")) == "", 5000, what);
  /** The switch as the page shows it. */
  const shown = () =>
    page.evaluate(() => {
      const box = document.getElementById("public-sharing") as HTMLInputElement;
      return `${box.checked ? "on" : "off"}${box.disabled ? ", disabled" : ""}`;
    });
  /** The question before link sharing goes off (a dialog of the page's own), as it shows; "" while there is none. */
  const offAsked = () => page.evaluate(() => (document.querySelector("dialog.proceed[open]") as HTMLElement | null)?.innerText ?? "");
  const press = (key: string) => page.keyboard.press(key);
  /**
   * Flips the switch on the Access page with the Space key, as the admin does; turning it on asks nothing, and
   * turning it off asks in the page's dialog, where Tab and Enter take "Turn off and delete links".
   */
  const setPublic = async (on: boolean) => {
    expect(await shown()).toBe(on ? "off" : "on");
    // (No Save button: the switch saves as it changes, and the save mark says so.)
    await page.focus("#public-sharing");
    await press("Space");
    if (!on) {
      await soon(offAsked).toContain("Turn off link sharing?");
      await press("Tab");
      await press("Enter");
    }
    await soon(shown).toBe(on ? "on" : "off");
    await saved(`public sharing ${on ? "on" : "off"}`);
  };
  /** The Share dialog's row for everyone on the server, as it shows: its title, its role and the line under it. */
  const orgRow = () =>
    page.evaluate(() => {
      const select = document.getElementById("share-org") as HTMLSelectElement;
      const row = select.closest<HTMLElement>(".share-row")!;
      const [title, says] = [row.querySelector("label span")!, row.querySelector("label small")!].map((e) => e.textContent);
      return row.getBoundingClientRect().height == 0 ? "no row" : `${title} | ${select.value} | ${says}`;
    });
  /** The option of Sign-in that is chosen. */
  const rule = () => page.$eval('input[name="sign-in"]:checked', (r) => (r as HTMLInputElement).value);
  /** Moves Sign-in's choice with an arrow key, from the chosen option; it saves by itself. */
  const moveRule = async (key: "ArrowUp" | "ArrowDown", to: string) => {
    await page.focus('input[name="sign-in"]:checked');
    await press(key);
    await soon(rule).toBe(to);
    await saved(`Sign-in: ${to}`);
  };

  test("a document shared with everyone on the server opens for whoever is signed in, who has it on their list from then on, and for nobody who is not; link sharing off changes neither", async ({
    tab,
  }) => {
    page = tab.page;
    [open, closed] = [await newDoc(root), await newDoc(root)];
    expect((await share(root, open.id, "*", "viewer")).status).toBe(200);
    // Link sharing on (local development starts so): someone signed out is sent to sign in; Cy, signed in, opens it,
    // and has it on his list from then on, with no Archive: he has no share of his own.
    expect(await stranger(open.address)).toBe(302);
    expect(await listed(open)).toBe("no row");
    expect(await signedIn(open.address)).toBe(200);
    await soon(() => listed(open)).toBe("row");
    await access();
    // The three sections: Sign-in, one choice of three; the admins; and what users can share.
    expect(await page.$$eval("main h3, main .lede", (els) => els.map((e) => e.textContent))).toEqual([
      "Sign-in",
      "Admins",
      "Admins can always sign in",
      "Sharing",
    ]);
    expect(await page.$$eval("section.signin .choice-head", (ls) => ls.map((l) => (l as HTMLElement).innerText))).toEqual([
      "Let anyone sign in",
      "Only people in this group",
      "Only these people",
    ]);
    expect(await page.$$eval("section.everyone li.setting", (ls) => ls.map((l) => (l as HTMLElement).innerText.split("\n")[0]))).toEqual([
      "Users can share via link",
      "People who aren't signed in can open share links",
    ]);
    // No line between the page's rows. A row with one is named by its section, list and stylesheets: once in a gate
    // (2026-12-11, at load 30) a row had one, and the cause wasn't seen.
    expect(
      await page.$$eval("main ol.rows > li", (ls) =>
        ls
          .filter((l) => getComputedStyle(l).borderBottomWidth != "0px" || getComputedStyle(l).borderTopWidth != "0px")
          .map(
            (l) =>
              `${l.closest("section")?.className} > ${l.parentElement?.className} > ${l.className}; sheets ${document.styleSheets.length}`
          )
      )
    ).toEqual([]);
    // The current user's "you" badge stays clear of the Last seen column even with the agent panel open.
    expect(
      await page.evaluate(() => {
        const badge = document.querySelector("ol.users .who .badge")?.getBoundingClientRect();
        const seen = document.querySelector("ol.users > li > time")?.getBoundingClientRect();
        return !!badge && !!seen && (seen.width == 0 || badge.right <= seen.left);
      })
    ).toBe(true);
    await setPublic(false);
    expect(await asked()).toBe("");
    expect(await stranger(open.address)).toBe(302);
    expect(await signedIn(open.address)).toBe(200);
  });

  test("off: the server refuses a share link; the Share dialog keeps the row for everyone on the server, and its change opens the document for someone signed in; on again, with no question", async () => {
    // The operation refuses a link, for a page and an agent alike.
    const refused = await share(root, closed.id, "/s", "viewer");
    expect([refused.status, refused.error]).toEqual([403, expect.stringContaining("Link sharing is off on this server")]);
    await page.goto(`${root}/documents`);
    // The row's Shared cell is its Share button: Enter on it opens the dialog.
    const cell = page.locator(`button.share[data-id="${closed.id}"]`);
    await cell.focus();
    await page.keyboard.press("Enter");
    await soon(orgRow).toBe("Everyone on this server | none | Off");
    expect([await page.isVisible("#share .people li"), await page.isVisible("#share .link-off")]).toEqual([true, true]);
    // She gives everyone on the server a view: Cy, who is on no line of the list, opens it at its address, signed in.
    expect(await signedIn(closed.address)).toBe(403);
    await page.selectOption("#share-org", "viewer");
    await soon(orgRow).toBe(
      "Everyone on this server | viewer | Everyone who can sign in to this server can view, at the document's address"
    );
    // The row behind the dialog follows: its cell says who has the document now.
    await soon(() => cell.getAttribute("aria-label")).toContain("everyone on this server can view");
    await soon(() => signedIn(closed.address)).toBe(200);
    await soon(() => listed(closed)).toBe("row");
    expect(await stranger(closed.address)).toBe(302);
    // The share taken away: refused again, and off Cy's list.
    await page.selectOption("#share-org", "none");
    await soon(() => signedIn(closed.address)).toBe(403);
    expect(await listed(closed)).toBe("no row");
    await press("Escape");
    await access();
    await setPublic(true);
    expect(await asked()).toBe("");
    expect(await stranger(open.address)).toBe(302);
    expect(await signedIn(open.address)).toBe(200);
  });

  test("a share link opens the document for whoever opens it signed in, and it is theirs at its own address and on their list from then on; a link that is none says so in place", async () => {
    const made = await runTool<{ link: string }>(root, "share_document", { document: closed.id, login: "/s", role: "viewer" });
    expect(made.status).toBe(200);
    expect(await signedIn(closed.address)).toBe(403);
    // Cy opens the link: the page sends its token and goes on to the document's own address, which has no token.
    await page.goto((made.result?.link ?? "").replace("/s/#", `/s/?user=${cy}#`));
    await page.waitForURL((u) => u.pathname == closed.address);
    expect(page.url()).toBe(`${root}${closed.address}?user=${cy}`);
    expect(await signedIn(closed.address)).toBe(200);
    expect(await listed(closed)).toBe("row");
    // A link that is none: the page says so, and offers no sign-in to someone who is signed in.
    await page.goto(`${root}/s/?user=${cy}#not-a-link`);
    await soon(() => page.textContent("#open-link")).toBe("That share link doesn't work: it was reset or turned off, or it isn't whole.");
    expect(await page.isVisible("#open-link-sign-in")).toBe(false);
    // The page took the token out of the address as it read it.
    expect(page.url()).toBe(`${root}/s/?user=${cy}`);
    await access();
  });

  test("the Share dialog's link row: the link's role, its address with Copy link, Reset link and No access that ask first; off, the admin is asked with the count, Cancel keeps it, and the dialog says links are off", async () => {
    await page.goto(`${root}/documents`);
    await page.click(`button.share[data-id="${closed.id}"]`);
    const row = () =>
      page.evaluate(() => {
        const box = document.querySelector<HTMLElement>("#share .link-box")!;
        const sel = document.querySelector<HTMLSelectElement>('#share select[aria-label="Share link access"]')!;
        return `${sel.value} | ${sel.parentElement!.querySelector("small")!.textContent} | ${box.hidden ? "no box" : box.querySelector(".link-url")!.textContent}`;
      });
    const hint = () => page.textContent("#share-hint");
    // The link made by the last step, as its owner sees it.
    const link = (await runTool<{ access: { link: string } }>(root, "ls", { document: closed.id })).result!.access.link;
    await soon(row).toBe(`viewer | Must sign in to this server · requires the share link | ${link}`);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.click("#share .link-act:text-is('Copy link')");
    await soon(hint).toBe("Copied.");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
    // Reset link asks first; Confirm reset makes a new link, and the old one opens nothing: off the list of Cy, who
    // opened it.
    await page.click("#share .link-act:text-is('Reset link')");
    expect([await hint(), await page.isVisible("#share .link-act:text-is('Confirm reset')")]).toEqual(["Old links stop working.", true]);
    await page.click("#share .link-act:text-is('Confirm reset')");
    await soon(hint).toBe("Link reset.");
    const reset = await page.textContent("#share .link-url");
    expect([reset != link, await page.isVisible("#share .link-act:text-is('Confirm reset')"), await listed(closed)]).toEqual([
      true,
      false,
      "no row",
    ]);
    // No access asks first, as Reset link does, and the menu keeps the link's role until Confirm no access: then the
    // link is gone. Can view again: a new link.
    await page.selectOption('#share select[aria-label="Share link access"]', "none");
    expect([
      await hint(),
      await page.isVisible("#share .link-act:text-is('Confirm no access')"),
      await page.inputValue('#share select[aria-label="Share link access"]'),
    ]).toEqual(["Turn the link off? It stops working for good.", true, "viewer"]);
    await page.click("#share .link-act:text-is('Confirm no access')");
    await soon(hint).toBe("Link invalidated.");
    expect(await row()).toBe("none | Off | no box");
    await page.selectOption('#share select[aria-label="Share link access"]', "commenter");
    await soon(hint).toBe("Link created.");
    await press("Escape");
    // Off: the admin is asked first, with how many links go; Cancel keeps the switch on.
    await access();
    await page.focus("#public-sharing");
    await press("Space");
    await soon(offAsked).toContain("This deletes the one active share link immediately.");
    await press("Escape");
    await soon(offAsked).toBe("");
    expect(await shown()).toBe("on");
    await setPublic(false);
    // The dialog says so where the link's row was; the row for everyone on the server stays.
    await page.goto(`${root}/documents`);
    await page.click(`button.share[data-id="${closed.id}"]`);
    await soon(() => page.isVisible("#share .link-off")).toBe(true);
    expect(await page.textContent("#share .link-off")).toBe("Share links are turned off by an admin.");
    expect([await page.isVisible("#share-org"), await page.isVisible("#share .link-box")]).toEqual([true, false]);
    await press("Escape");
    await access();
    await setPublic(true);
  });

  test("signed-out reading: off, a share link asks someone who is not signed in to sign in; the admin turns it on with the question, and the link opens the document to view; Reset link puts them out", async () => {
    const made = await runTool<{ link: string }>(root, "share_document", { document: closed.id, login: "/s", role: "editor" });
    expect(made.status).toBe(200);
    const out = { name: signedOutCookie(own), value: "1", url: root };
    const reads = () => page.evaluate(() => (document.getElementById("signed-out-links") as HTMLInputElement).checked);
    /** The document's own address, asked by this browser with no sign-in on the way. */
    const direct = async () => (await page.request.get(root + closed.address, { maxRedirects: 0 })).status();
    // Off, as a server starts: signed out, the link's page offers the sign-in, and the document's address asks for one.
    expect(await reads()).toBe(false);
    await page.context().addCookies([out]);
    await page.goto(made.result!.link);
    await soon(() => page.isVisible("#open-link-sign-in")).toBe(true);
    expect(await page.textContent("#open-link")).toBe("Sign in to open this document.");
    expect(await direct()).toBe(302);
    // The admin turns it on: the page asks first, and Cancel keeps it off.
    await page.context().clearCookies({ name: out.name });
    await access();
    await page.focus("#signed-out-links");
    await press("Space");
    await soon(offAsked).toContain("Existing link-shared documents will become viewable without signing in.");
    // Saved elsewhere meanwhile, as it is: its row waits, or Escape's focus would go to a switch that is gone.
    const heard = page.waitForResponse((r) => r.url().includes("/api/news/rows"));
    expect((await runTool(root, "set_access", { action: "signed_out", on: false })).status).toBe(200);
    await heard;
    await press("Escape");
    await soon(offAsked).toBe("");
    expect(await reads()).toBe(false);
    // A slow server: on goes; off meanwhile; on asks again, put away. The server's on never shows.
    const sets = await hold(page, { url: /\/api\/tools\/set_access/ });
    await press("Space");
    await soon(offAsked).toContain("Allow signed-out reading?");
    await press("Tab");
    await press("Enter");
    await soon(sets.waiting).toBe(1);
    await press("Space");
    await soon(reads).toBe(false);
    await press("Space");
    await soon(offAsked).toContain("Allow signed-out reading?");
    await press("Escape");
    const onHeard = page.waitForResponse(async (r) => r.url().includes("/news/rows") && (await r.text()).includes('links\\" checked'));
    await sets.pass();
    await onHeard;
    expect(await reads()).toBe(false);
    await sets.end();
    await saved("signed-out reading off again");
    expect(await reads()).toBe(false);
    await press("Space");
    await soon(offAsked).toContain("Allow signed-out reading?");
    await press("Tab");
    await press("Enter");
    await soon(reads).toBe(true);
    await saved("signed-out reading on");
    // Signed out, the link opens the document at its own address, to view: no editor, and no agent of the page's.
    // On the way the link's page asks nothing that is refused: the console has no error.
    const said: string[] = [];
    const hear = (m: { type(): string; text(): string }) => void (m.type() == "error" && said.push(m.text()));
    page.on("console", hear);
    await page.context().addCookies([out]);
    await page.goto(made.result!.link);
    await page.waitForURL((u) => u.pathname == closed.address);
    expect(page.url()).toBe(root + closed.address);
    await soon(() => page.locator("#frame").count()).toBe(1);
    page.off("console", hear);
    expect(said).toEqual([]);
    expect(await page.locator('meta[name="erga-base"], meta[name="erga-llm-token"]').count()).toBe(0);
    expect(await direct()).toBe(200);
    // The link is to edit: where the pencil is, the bar offers the sign-in for that, back to this address.
    expect(await page.locator(".erga-view-buttons .erga-sign-in-to:visible").textContent()).toBe("Sign in to edit");
    expect(await page.getAttribute(".erga-sign-in-to", "href")).toBe(`/auth/sign-in?next=${encodeURIComponent(closed.address)}`);
    // Reset link: the browser that opened the old link is out at its next request.
    expect((await runTool(root, "share_document", { document: closed.id, login: "/s", role: "editor", reset_link: true })).status).toBe(
      200
    );
    expect(await direct()).toBe(302);
    await page.context().clearCookies({ name: out.name });
    await access();
  });

  test("Sign-in's choice changes independently of public sharing; while anyone may sign in, a share with everyone counts for nothing and the Share dialog says it is kept", async () => {
    // As a server starts: only the listed people. Down from the last option is the first: anyone.
    expect(await rule()).toBe("people");
    await moveRule("ArrowDown", "anyone");
    expect(await shown()).toBe("on");
    // No organization now: the share with everyone that the document has opens it for nobody. It is kept, and its
    // Share dialog says so (its owner can take it away there: dev/oracles/client/share-list-access-protocol.ts).
    await soon(() => signedIn(open.address)).toBe(403);
    expect(await stranger(open.address)).toBe(302);
    await page.goto(`${root}/documents`);
    await page.click(`button.share[data-id="${open.id}"]`);
    await soon(() => page.isVisible('#share select[aria-label="Share link access"]')).toBe(true);
    expect(await orgRow()).toBe(
      "Everyone on this server | viewer | Not in use while anyone can sign in. It counts again when sign-in is restricted."
    );
    await press("Escape");
    await access();
    await moveRule("ArrowUp", "people");
    expect(await shown()).toBe("on");
    await soon(() => signedIn(open.address)).toBe(200);
    expect(await stranger(open.address)).toBe(302);
  });

  test("someone who can't sign in here: a member's Share card says to ask an admin; an admin's adds them and shares, and their first sign-in has it", async () => {
    const mo = unique("mo"),
      rex = `${unique("rex")}@example.net`,
      kit = `${unique("kit")}@example.net`;
    const admin = <T = any>(name: string, args: Record<string, unknown>) => runTool<T>(root, name, args);
    // Mo, a listed person; then a group, so that not everyone may sign in (as local development lets while no group is set).
    const hers = await newDoc(root, await signIn(root, mo));
    expect((await admin("set_user", { action: "role", login: mo, role: "user" })).status).toBe(200);
    const rule = await admin("set_access", { action: "group", kind: "workspace", value: "example.org", proceed: true });
    expect(rule.status).toBe(200);
    const card = async (at: string, who: string) => {
      await page.goto(`${root}${at}&user=${who}`);
      await editorUp(page);
      await clickOn(page, "#btn-share");
      await page.focus("#sharing-add input[name=who]");
    };
    const status = () => page.evaluate(() => document.getElementById("sharing-status")!.textContent);
    const listed = () =>
      page.evaluate(() => [...document.querySelectorAll("#sharing-list li .who")].map((w) => w.firstChild!.textContent!.trim()));
    // (Was: '"rex@example.net" isn't a login'.) Mo's card says why, and to ask an admin; it offers her nothing.
    await card(hers.at, mo);
    await page.keyboard.type(rex);
    await press("Enter");
    await soon(status).toBe(`${rex} doesn't have access to this Erga server yet. Ask an admin to add them, then share it again.`);
    expect(await page.locator("#sharing-status button").count()).toBe(0);
    // The admin's card says the same, and offers to add them; its button does, and shares.
    const mine = await newDoc(root);
    await card(mine.at, "tester");
    await page.keyboard.type(kit);
    await press("Enter");
    await soon(status).toBe(`${kit} doesn't have access to this Erga server yet.Add ${kit} to this server and share`);
    expect(await listed()).toEqual(["tester"]);
    await clickOn(page, "#sharing-status button.offer");
    await soon(listed).toEqual(["tester", kit]);
    // While the listed people sign in, the card's row for everyone has no name.
    expect(await page.textContent(".sharing-org label")).toBe("Everyone on this server");
    expect(await status()).toBe(`${kit} hasn't signed in yet: they'll see it when they first sign in.`);
    expect(await page.inputValue("#sharing-add input[name=who]")).toBe("");
    // Kit waits on the Access page as the admin's Add user makes her; her first sign-in takes the share.
    const people = await admin<{ users: { handle?: string; role: string; waiting?: true }[] }>("people", {});
    expect(people.result?.users.find((p) => p.handle == kit)).toMatchObject({ role: "user", waiting: true });
    const login = unique("kit");
    await firstSignIn(root, login, kit);
    expect((await getter(root)(`${mine.address}?user=${login}`)).status).toBe(200);
    // The group decides who signs in: at the next share made elsewhere, the open card's row has the group's name.
    expect((await admin("set_access", { action: "sign_in", rule: "group", proceed: true })).status).toBe(200);
    expect((await share(root, mine.id, "*", "viewer")).status).toBe(200);
    await soon(() =>
      page.evaluate(
        () =>
          `${document.querySelector(".sharing-org label")!.textContent} | ${(document.getElementById("sharing-org") as HTMLSelectElement).value}`
      )
    ).toBe("Everyone in example.org | viewer");
    await press("Escape");
    await admin("set_access", { action: "sign_in", rule: "people", proceed: true });
    await admin("set_access", { action: "group", proceed: true });
  });

  // (Cut list, brought back.) The homepage project has no owner: nobody shares it, and the card says so.
  test("an admin in the homepage project's editor has Share from the first frame on, and its card is the one line", async () => {
    // The homepage project, as a deploy makes it.
    await deployHome(own);
    await page.setViewportSize({ width: 1200, height: 800 });
    await agentClosed(page);
    await watchShare(page);
    await page.goto(`${root}/_home?edit`);
    await editorUp(page);
    expect(await shareButton(page)).toEqual({ shown: true, off: false, tip: "Share", card: false, states: ["there 1"] });
    await clickOn(page, "#btn-share");
    await soon(() => shareCard(page)).toEqual({
      people: [],
      form: false,
      locked: "Only the owner, and an editor this document is shared with by name, can share it.",
      switch: false,
    });
  });
});
