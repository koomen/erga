// Share: who may open and edit a document, and how access is given, taken away and asked for.
//
// The first journey is one owner, one document and one reader (Ada) on the shared server. Nobody but the owner opens
// the document; a viewer only looks, also in the room; an editor edits, with Share off; access taken away closes the
// open editor; Ada asks for access; the owner shares from the documents list and its Share dialog. A reader has
// their agent in the viewer. The rules of access are checked with requests (`?user=`), the dialogs on the page.
// The second journey is the admin's switch "Users can share via link", on a server of this file's own: it
// changes the whole server. A share with everyone on the server is apart from it: it opens for whoever is signed in,
// with the switch on or off, and there is none where anyone may sign in.
import { framed, pagesFetch } from "../helpers/pages-fetch";
import { agentClosed, expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { joinRoom } from "../helpers/room";
import { deployHome } from "../helpers/server";
import { runTool } from "../helpers/tools";
import { editorUp, firstSignIn, getter, newDoc, sent, share, signedOut, signedOutCookie, signIn, soon, unique } from "./access";
import { clickOn } from "../helpers/press";
import { markOf } from "../helpers/save-mark";
import { hold } from "../helpers/hold";

const [s, own] = await Promise.all([servers.main(), servers.of("share")]);

type Access = { permissions: { login: string; role: string }[]; requests: { login: string }[]; editorsShare: boolean };

/**
 * From before the page's first frame to now, each state the editor's Share button had, as the person sees it: whether
 * it showed, and how strong its icon was. Every change in the page writes one down (in window.__share).
 */
const watchShare = (page: Page) =>
  page.addInitScript(() => {
    if (window.top != window) return;
    const seen: string[] = ((window as any).__share = []);
    const note = () => {
      const b = document.getElementById("btn-share");
      if (!b) return;
      const svg = b.querySelector("svg");
      const state = `${b.hidden || !b.isConnected ? "gone" : "there"} ${svg ? getComputedStyle(svg).opacity : "?"}`;
      if (seen[seen.length - 1] != state) seen.push(state);
    };
    new MutationObserver(note).observe(document, { subtree: true, childList: true, attributes: true });
  });

/** The editor's Share button as the page shows it now, and each state it had. */
const shareButton = (page: Page) =>
  page.evaluate(() => {
    const b = document.getElementById("btn-share")!,
      r = b.getBoundingClientRect();
    return {
      shown: !b.hidden && r.width > 0,
      off: b.getAttribute("aria-disabled") == "true",
      tip: b.dataset.tip,
      card: !document.getElementById("sharing")!.hidden,
      states: (window as any).__share as string[],
    };
  });

/** The editor's Share card as the person sees it: the people listed, whether the form shows, the line for who may not share, and whether the owner's switch shows. */
const shareCard = (page: Page) =>
  page.evaluate(() => {
    const shows = (sel: string) => {
      const e = document.querySelector<HTMLElement>(sel)!;
      return !e.hidden && e.getClientRects().length > 0;
    };
    return {
      people: [...document.querySelectorAll("#sharing-list li .who")].map((w) => w.firstChild!.textContent!.trim()),
      form: shows("#sharing-add"),
      locked: shows("#sharing-locked") ? document.getElementById("sharing-locked")!.innerText : "",
      switch: shows(".sharing-editors"),
    };
  });

journey("an owner shares a document with a reader", () => {
  let page: Page;
  const root = s?.root,
    get = getter(root);
  const owner = unique("own"),
    ada = unique("ada"),
    bo = unique("bo"),
    cy = unique("cy");
  let cookie: string, doc: Awaited<ReturnType<typeof newDoc>>;
  /** A request as the owner (their cookie), or as someone else (`?user=`). */
  const mine = (path: string, init: RequestInit = {}) => get(path, { ...init, headers: { Cookie: cookie, ...(init.headers as object) } });
  const as = (who: string, path: string, init?: RequestInit) => get(`${path}${path.includes("?") ? "&" : "?"}user=${who}`, init);
  const tool = <T = any>(name: string, args: Record<string, unknown>, who = owner) => runTool<T>(root, name, args, { user: who });
  const access = async () => (await tool<{ access: Access }>("ls", { document: doc.id })).result!.access;
  const shared = async () => (await access()).permissions.map((x) => `${x.login}:${x.role}`).join();
  /** The page's text in storage (written a moment after an edit), and as the room serves it (at once). */
  const stored = async () => (await mine(`/d/${doc.id}/api/stored/index.html`)).text();
  const served = async () => (await mine(`/d/${doc.id}/doc/index.html`)).text();
  const put = (who: string, path: string, body: string) => as(who, `/d/${doc.id}/api/stored/${path}`, { method: "PUT", body });

  test("someone the document is not shared with cannot open it, nor reach its host, and is told why", async () => {
    cookie = await signIn(root, owner);
    doc = await newDoc(root, cookie);
    expect(doc.address).toBe(`/${owner}/untitled`);
    const r = await as(ada, doc.address);
    expect(r.status).toBe(403);
    expect(await r.text()).toContain("has not shared this document with");
    expect((await as(ada, `/d/${doc.id}/api/doc`)).status).toBe(403);
  });

  test("a viewer opens it and has it on their list, view only; they cannot write, rename, delete or share it", async () => {
    const made = await share(root, doc.id, ada, "viewer", owner);
    expect(made.status).toBe(200);
    expect(made.result?.permissions.map((x) => `${x.login}:${x.role}`)).toEqual([`${owner}:owner`, `${ada}:viewer`]);
    expect((await as(ada, doc.address)).status).toBe(200);
    expect((await as(ada, `/d/${doc.id}/doc/index.html`)).ok).toBe(true);
    const list = await (await as(ada, "/documents")).text();
    expect(list).toContain(`href="${doc.address}?user=${ada}&amp;edit"`);
    expect(list).toContain(`${owner} · view only`);
    expect(list).not.toContain(`value="${doc.id}"`);
    expect((await put(ada, "index.html", "<h1>Mine now</h1>")).status).toBe(403);
    expect((await tool("rename_document", { document: doc.id, title: "Viewer's title" }, ada)).status).toBe(403);
    expect((await tool("delete_document", { document: doc.id }, ada)).status).toBe(403);
    expect((await share(root, doc.id, bo, "editor", ada)).status).toBe(403);
    // The owner's tools say who it is shared with; a viewer's do not.
    expect(await shared()).toBe(`${owner}:owner,${ada}:viewer`);
    const hers = await tool<{ access?: Access }>("ls", { document: doc.id }, ada);
    expect([hers.status, hers.result?.access]).toEqual([200, undefined]);
  });

  test("the viewer names the document's own origin at its public path with no pass; pages origin serves only the public loader and /d/<id>/files/* enforces auth", async () => {
    const viewer = await (await mine(doc.address)).text();
    const meta = (name: string) => new RegExp(`<meta name="${name}" content="([^"]+)">`).exec(viewer)?.[1] ?? "";
    const url = meta("erga-pages");
    expect(url, viewer.slice(0, 1500)).toBeTruthy();
    expect(meta("erga-pass")).toBe("");
    const at = new URL(url),
      origin = new URL(root).origin;
    expect(at.hostname.startsWith(`${doc.id}-${owner}.`), url).toBe(true);
    expect(at.origin).not.toBe(origin);
    expect(at.pathname).toBe(`${doc.address}/`);
    // The pages origin serves only the credential-free public loader for navigations (zero cookies, zero document HTML) and 403 for direct files.
    const frame = await framed(`${url}index.html`);
    expect(frame.status).toBe(200);
    expect(frame.headers.get("content-security-policy") ?? "").toMatch(new RegExp(`frame-ancestors [^;]*${origin}`));
    expect(frame.headers.get("cache-control")).toBe("public, no-cache");
    expect(frame.headers.getSetCookie()).toEqual([]);
    const loaderHtml = await frame.text();
    expect(loaderHtml).toContain("erga-pf-boot");
    expect(loaderHtml).not.toContain("erga-hello");
    expect((await pagesFetch(`${url}index.html`)).status).toBe(403);
    expect((await pagesFetch(`${at.origin}/documents`)).status).toBe(403);
    // The shell fetches document pages & raw files from /d/<id>/files/* with first-party session + X-Erga-Parent-Fetch: 1.
    const pfPage = await mine(`/d/${doc.id}/files/index.html`, {
      headers: { "X-Erga-Parent-Fetch": "1", "X-Erga-Page": "1", "Sec-Fetch-Site": "same-origin" },
    });
    expect(pfPage.status).toBe(200);
    expect(pfPage.headers.get("content-security-policy")).toMatch(/^sandbox\b/);
    expect(pfPage.headers.get("x-erga-frame-csp")).toBe(`frame-ancestors ${origin}`);
    const html = await pfPage.text();
    expect(html.replace(/<script[^]*?<\/script>/g, "")).not.toContain("data-erga-text");
    expect(html.indexOf("erga-hello")).toBeGreaterThan(0);
    const raw = await mine(`/d/${doc.id}/files/index.html`, {
      headers: { "X-Erga-Parent-Fetch": "1", "Sec-Fetch-Site": "same-origin" },
    });
    expect([raw.status, raw.headers.get("cache-control")]).toEqual([200, "private, no-cache"]);
    expect(await raw.text()).toBe(await (await mine(`/d/${doc.id}/doc/index.html`)).text());
    // Missing header, unshared user, or signed-out caller gets 403/401.
    expect((await mine(`/d/${doc.id}/files/index.html`)).status).toBe(403);
    expect((await fetch(`${root}/d/${doc.id}/files/index.html?user=${bo}`, { headers: { "X-Erga-Parent-Fetch": "1" } })).status).toBe(403);
    expect(
      (
        await fetch(`${root}/d/${doc.id}/files/index.html`, {
          headers: { "X-Erga-Parent-Fetch": "1", Cookie: `erga_signed_out_${new URL(root).port}=1` },
        })
      ).status
    ).toBe(401);
  });

  test("in the room, a viewer sees every edit and theirs reach nobody, nor storage; made an editor, their edits land", async () => {
    const host = `${root}/d/${doc.id}`;
    const me = await joinRoom(host, owner),
      viewer = await joinRoom(host, ada);
    try {
      viewer.insertAfter("<p>", "Viewer was here. ");
      // The viewer's edit has gone out before the owner's is made: once the room serves the owner's, it has had both.
      await until(() => sent(viewer), 2000, "the viewer's edit sent");
      me.insertAfter("<p>", "Owner was here. ");
      await until(() => viewer.str().includes("Owner was here."), 5000, "the viewer sees the owner's edit");
      // (Storage has an edit a second later: the step after the next one reads it there, with no wait.)
      await until(async () => (await served()).includes("Owner was here."), 5000, "the room serves the owner's edit");
      expect(me.str()).not.toContain("Viewer was here.");
      expect(await served()).not.toContain("Viewer was here.");
      viewer.leave();
      await share(root, doc.id, ada, "editor", owner);
      const editor = await joinRoom(host, ada);
      try {
        editor.insertAfter("<p>", "Editor was here. ");
        await until(() => me.str().includes("Editor was here."), 5000, "an editor's edit reaches the owner");
        expect((await put(ada, "notes.txt", "hi")).ok).toBe(true);
      } finally {
        editor.leave();
      }
    } finally {
      viewer.leave();
      me.leave();
    }
  });

  // The Share button once showed and then went away for an editor who is not the owner.
  test("an editor by name has Share from the first frame on: the list while the owner lets editors share, one line once not; let again, they add someone", async ({
    tab,
  }) => {
    page = tab.page;
    await page.setViewportSize({ width: 1200, height: 800 });
    await agentClosed(page);
    await watchShare(page);
    await page.goto(`${root}${doc.at}&user=${ada}`);
    await editorUp(page);
    // Every state it had: there, at full strength; never gone, never dimmed.
    expect(await shareButton(page)).toEqual({ shown: true, off: false, tip: "Share", card: false, states: ["there 1"] });
    await clickOn(page, "#btn-share");
    // The whole list, and no switch: that is the owner's.
    await soon(() => shareCard(page)).toEqual({ people: [owner, ada], form: true, locked: "", switch: false });
    await until(() => page.evaluate(() => document.body.classList.contains("erga-listening")), 15_000, "Ada's editor joined its room");
    // The owner lets editors share no more: the open card is one line. Let again: the list is back, and she adds Cy
    // with real keys. (The owner takes him out again, for the steps after this one.)
    expect((await tool("share_document", { document: doc.id, editors_share: false })).status).toBe(200);
    await soon(() => shareCard(page)).toEqual({
      people: [],
      form: false,
      locked: "Only the owner can share this document.",
      switch: false,
    });
    expect((await tool("share_document", { document: doc.id, editors_share: true })).status).toBe(200);
    await soon(() => shareCard(page)).toEqual({ people: [owner, ada], form: true, locked: "", switch: false });
    await page.locator("#sharing-add input").click();
    await page.keyboard.type(cy);
    await page.keyboard.press("Enter");
    await soon(shared).toBe(`${owner}:owner,${ada}:editor,${cy}:editor`);
    expect((await share(root, doc.id, cy, "none", owner)).status).toBe(200);
    await page.keyboard.press("Escape");
  });

  test("access taken away while their editor is open: the page opens again and says so, and they write no more", async () => {
    await until(() => page.evaluate(() => document.body.classList.contains("erga-listening")), 15_000, "Ada's editor joined its room");
    // Storage has the edits of the step in the room by now: the owner's and the editor's, and never the viewer's.
    await until(
      async () => /Owner was here\..*Editor was here\.|Editor was here\..*Owner was here\./s.test(await stored()),
      10_000,
      "the edits stored"
    );
    expect(await stored()).not.toContain("Viewer was here.");
    await page.evaluate(() => {
      (window as any).beforeTheChange = true;
    });
    await share(root, doc.id, ada, "none", owner);
    await until(
      () => page.evaluate(() => !(window as any).beforeTheChange && document.readyState == "complete").catch(() => false),
      10_000,
      "Ada's page opened again"
    );
    expect(await page.locator("main").innerText()).toContain(`${owner} has not shared this document with ${ada}.`);
    // Room 4403 cleared any per-person versioned file cache entries for this document before reloading.
    expect(
      await page.evaluate(async (id) => {
        if (!(await caches.keys()).includes("erga-doc-files-v1")) return 0;
        const c = await caches.open("erga-doc-files-v1");
        return (await c.keys()).filter((r) => new URL(r.url).pathname.startsWith(`/__erga_doc_cache/${id}/`)).length;
      }, doc.id)
    ).toBe(0);
    expect((await put(ada, "index.html", "<h1>Still mine</h1>")).status).toBe(403);
  });

  test("the page with no access has three ways out; Ask tells the owner, one time for each person", async () => {
    expect(await page.locator("main .ways > *").allInnerTexts()).toEqual([
      `Ask ${owner} for access`,
      "Use another account",
      "Your documents",
    ]);
    expect(await page.locator("main .ways a").evaluateAll((l) => l.map((a) => new URL((a as HTMLAnchorElement).href).pathname))).toEqual([
      "/auth/logout",
      "/documents",
    ]);
    await page.locator("#ask-access").click();
    await soon(() => page.locator("#ask-access").innerText()).toBe("Asked");
    expect(await page.locator("#ask-access").isDisabled()).toBe(true);
    expect(await page.locator("#ask-note").innerText()).toBe(`${owner} sees your request on their documents list.`);
    // The page remembers; a second request changes nothing.
    await page.reload();
    await soon(() => page.locator("#ask-access").innerText()).toBe("Asked");
    // Bo asks through his agent's tool, two times.
    expect((await tool("request_access", { document: doc.id }, bo)).error).toBeUndefined();
    expect((await tool("request_access", { document: doc.id }, bo)).error).toBeUndefined();
    expect((await access()).requests.map((r) => r.login).sort()).toEqual([ada, bo].sort());
  });

  test("the owner sees the requests at the top of the documents list, and shares or declines there", async () => {
    const asks = () =>
      page.locator("ul.asks li").evaluateAll((l) => l.map((li) => (li as HTMLElement).innerText.replace(/\s+/g, " ").trim()));
    await page.goto(`${root}/auth/github?as=${owner}&next=/documents`);
    expect((await asks()).sort()).toEqual(
      [`${ada} asks for access to Untitled Share Decline`, `${bo} asks for access to Untitled Share Decline`].sort()
    );
    // Share: Ada can view it. Decline: Bo can't, and his request doesn't come back.
    await page.locator(`ul.asks li[data-login="${ada}"] button.share`).click();
    await page.locator(`ul.asks li[data-login="${bo}"] button.decline`).click();
    await until(async () => !(await asks()).length, 5000, "the two requests go");
    expect((await as(ada, doc.address)).status).toBe(200);
    expect((await as(bo, doc.address)).status).toBe(403);
    expect((await tool("request_access", { document: doc.id }, bo)).error).toBeUndefined();
    await page.reload();
    expect(await asks()).toEqual([]);
    // Someone who has access has nothing to ask for.
    expect((await tool("request_access", { document: doc.id }, ada)).error).toMatch(/already/);
  });

  test("the Share dialog on the documents list adds a person, shares with everyone on the server, and stops sharing with a person", async () => {
    await page.evaluate((href) => {
      document.querySelector(`li a[href="${href}"]`)!.closest("li")!.querySelector<HTMLElement>("button.share")!.click();
    }, doc.at);
    const people = () => page.evaluate(() => document.querySelectorAll("#share .people li").length);
    const everyone = (role: string) =>
      page.evaluate((role) => {
        const select = document.getElementById("share-org") as HTMLSelectElement;
        select.value = role;
        select.dispatchEvent(new Event("change"));
      }, role);
    await soon(people).toBe(2);
    await page.evaluate((who) => {
      const f = document.querySelector<HTMLFormElement>("#share form.add")!;
      (f.elements.namedItem("who") as HTMLInputElement).value = who;
      (f.elements.namedItem("role") as HTMLSelectElement).value = "viewer";
      f.requestSubmit();
    }, cy);
    await soon(people).toBe(3);
    await everyone("editor");
    await soon(shared).toBe(`${owner}:owner,*:editor,${ada}:viewer,${cy}:viewer`);
    // Everyone who can sign in may open it now; an editor by that share still shares nothing.
    expect((await as(bo, doc.address)).status).toBe(200);
    expect((await share(root, doc.id, bo, "editor", bo)).status).toBe(403);
    await page.evaluate(() => document.querySelector<HTMLElement>("#share .people li:last-child button.act")!.click());
    await soon(people).toBe(2);
    await everyone("none");
    await soon(shared).toBe(`${owner}:owner,${ada}:viewer`);
    expect((await as(bo, doc.address)).status).toBe(403);
    // The owner's own permission can't be changed.
    expect((await share(root, doc.id, owner, "viewer", owner)).status).toBe(403);
    await page.keyboard.press("Escape");
  });

  test("a reader has their agent in the viewer, and no editor", async () => {
    await page.goto(`${root}${doc.address}?user=${ada}`);
    await page.locator(".erga-view-buttons").waitFor();
    expect(await page.evaluate(() => !!document.getElementById("agent"))).toBe(true);
    // A reader has no editor, so no Share button at any moment.
    expect(await page.evaluate(() => [(window as any).__share, !!document.querySelector(".erga-edit-button")])).toEqual([[], false]);
  });

  test("the owner's Share is on and opens the card, which follows a share made elsewhere", async () => {
    await page.goto(`${root}${doc.at}`);
    await editorUp(page);
    expect(await shareButton(page)).toEqual({ shown: true, off: false, tip: "Share", card: false, states: ["there 1"] });
    await clickOn(page, "#btn-share");
    await soon(async () => (await shareButton(page)).card).toBe(true);
    // (Cut list, brought back.) An agent shares the document, and stops: the open card lists them, and drops them.
    const listed = () =>
      page.evaluate(() => [...document.querySelectorAll("#sharing-list li .who")].map((w) => w.firstChild!.textContent!.trim()));
    await soon(listed).toEqual([owner, ada]);
    await until(
      () => page.evaluate(() => document.body.classList.contains("erga-listening")),
      15_000,
      "the owner's editor joined its room"
    );
    await share(root, doc.id, cy, "viewer", owner);
    await soon(listed).toEqual([owner, ada, cy]);
    await share(root, doc.id, cy, "none", owner);
    await soon(listed).toEqual([owner, ada]);
    // The owner's switch, on at the start: a click saves it, and a click puts it back.
    const editors = page.locator("#sharing-editors");
    expect(await editors.isChecked()).toBe(true);
    await editors.click();
    await soon(async () => (await access()).editorsShare).toBe(false);
    await editors.click();
    await soon(async () => (await access()).editorsShare).toBe(true);
  });

  test("the Share card takes an email: one of nobody here yet waits for their first sign-in, then is theirs; then it is their account's", async () => {
    const nia = unique("nia"),
      email = `${nia}@example.com`;
    const listed = () =>
      page.evaluate(() => [...document.querySelectorAll("#sharing-list li .who")].map((w) => w.firstChild!.textContent!.trim()));
    const status = () => page.textContent("#sharing-status");
    const add = async (who: string) => {
      await page.focus("#sharing-add input[name=who]");
      await page.keyboard.type(who);
      await page.keyboard.press("Enter");
    };
    // (Was: '"nia@example.com" isn't a login'.) The row is the address, waiting, from the server's answer on: no row before it.
    await add(email.toUpperCase());
    await soon(listed).toEqual([owner, ada, email]);
    expect(await status()).toBe(`${email} hasn't signed in yet: they'll see it when they first sign in.`);
    expect(await page.textContent("#sharing-list li:last-child .who small")).toBe("waiting");
    expect((await share(root, doc.id, email, "viewer", owner)).result?.permissions.map((p) => p.login)).toEqual([owner, ada, email]);
    // Her first sign-in, that address verified: the share is hers, and the open card says so.
    await firstSignIn(root, nia, email);
    expect((await as(nia, doc.address)).status).toBe(200);
    await soon(listed).toEqual([owner, ada, nia]);
    // Now her address is her account's: a share by it changes her row.
    await add(email);
    await soon(shared).toBe(`${owner}:owner,${ada}:viewer,${nia}:editor`);
    expect(await status()).toBe("");
    await share(root, doc.id, nia, "none", owner);
    await page.keyboard.press("Escape");
  });

  test("versioned file copy reuses subresources while unchanged, shows nothing after unsharing, and never leaks across users on a shared browser", async () => {
    const cacheKeys = () =>
      page.evaluate(async () => {
        if (!(await caches.keys()).includes("erga-doc-files-v1")) return [] as string[];
        const c = await caches.open("erga-doc-files-v1");
        return (await c.keys()).map((r) => new URL(r.url).pathname);
      });
    expect(
      (await tool("write", { document: doc.id, path: "theme.css", content: "body{background-color:rgb(250, 250, 240)}" })).error
    ).toBeUndefined();
    expect(
      (
        await tool("write", {
          document: doc.id,
          path: "index.html",
          content: `<!doctype html><html><head><link rel="stylesheet" href="theme.css"></head><body><h1>Cached doc</h1></body></html>`,
        })
      ).error
    ).toBeUndefined();

    // 1. Ada signs in and visits once -> theme.css is stored under Ada's per-person versioned cache key.
    await page.goto(`${root}/auth/github?as=${ada}&next=${encodeURIComponent(doc.address)}`);
    const frameBg = () =>
      page
        .frameLocator("#frame")
        .locator("body")
        .evaluate((b) => getComputedStyle(b).backgroundColor)
        .catch(() => "");
    await soon(frameBg, 10_000).toBe("rgb(250, 250, 240)");
    await until(
      async () => (await cacheKeys()).some((p) => p.startsWith(`/__erga_doc_cache/${doc.id}/${ada}/`) && p.endsWith("/theme.css")),
      5000,
      "Ada's versioned theme.css cached"
    );

    // 2. Ada's second visit while version is unchanged: page HTML is checked live, theme.css hits cache (0 network requests).
    const seen: string[] = [];
    const onReq = (r: { url(): string }) => {
      const p = new URL(r.url()).pathname;
      if (p.startsWith(`/d/${doc.id}/files/`)) seen.push(p);
    };
    page.on("request", onReq);
    try {
      await page.goto(`${root}${doc.address}`);
      await soon(frameBg, 10_000).toBe("rgb(250, 250, 240)");
    } finally {
      page.off("request", onReq);
    }
    expect(seen).toContain(`/d/${doc.id}/files/index.html`);
    expect(seen).not.toContain(`/d/${doc.id}/files/theme.css`);

    // 3. Unshare Ada -> Ada's next visit shows nothing from the copy.
    await share(root, doc.id, ada, "none", owner);
    await page.goto(`${root}${doc.address}`);
    expect(await page.locator("main").innerText()).toContain(`${owner} has not shared this document with ${ada}.`);
    expect(await page.locator("#frame").count()).toBe(0);

    // 4. Shared browser: owner caches theme.css, signs out, and Bo (without access) signs in -> nothing is shown and cache is empty.
    await page.goto(`${root}/auth/github?as=${owner}&next=${encodeURIComponent(doc.address)}`);
    await soon(frameBg, 10_000).toBe("rgb(250, 250, 240)");
    await until(
      async () => (await cacheKeys()).some((p) => p.startsWith(`/__erga_doc_cache/${doc.id}/${owner}/`) && p.endsWith("/theme.css")),
      5000,
      "Owner's versioned theme.css cached"
    );
    await page.goto(`${root}/auth/logout`);
    await until(
      () => page.evaluate(() => location.pathname == "/" && document.readyState == "complete").catch(() => false),
      10_000,
      "signed out"
    );
    await soon(cacheKeys).toEqual([]);
    await page.goto(`${root}/auth/github?as=${bo}&next=${encodeURIComponent(doc.address)}`);
    expect(await page.locator("main").innerText()).toContain(`${owner} has not shared this document with ${bo}.`);
    expect(await page.locator("#frame").count()).toBe(0);
    expect(await cacheKeys()).toEqual([]);
  });
});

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

  test("a document shared with everyone on the server opens for whoever is signed in, and for nobody who is not; link sharing off changes neither", async ({
    tab,
  }) => {
    page = tab.page;
    [open, closed] = [await newDoc(root), await newDoc(root)];
    expect((await share(root, open.id, "*", "viewer")).status).toBe(200);
    // Link sharing on (local development starts so): someone signed out is sent to sign in; Cy, signed in, opens it.
    expect(await stranger(open.address)).toBe(302);
    expect(await signedIn(open.address)).toBe(200);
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
    // No line between the page's rows.
    expect(
      await page.$$eval("main ol.rows > li", (ls) =>
        ls.every((l) => getComputedStyle(l).borderBottomWidth == "0px" && getComputedStyle(l).borderTopWidth == "0px")
      )
    ).toBe(true);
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
    await page.click(`button.share[data-id="${closed.id}"]`);
    await soon(orgRow).toBe("Everyone on this server | none | Off");
    expect([await page.isVisible("#share .people li"), await page.isVisible("#share .link-off")]).toEqual([true, true]);
    // She gives everyone on the server a view: Cy, who is on no line of the list, opens it at its address, signed in.
    expect(await signedIn(closed.address)).toBe(403);
    await page.selectOption("#share-org", "viewer");
    await soon(orgRow).toBe(
      "Everyone on this server | viewer | Everyone who can sign in to this server can view, at the document's address"
    );
    await soon(() => signedIn(closed.address)).toBe(200);
    expect(await stranger(closed.address)).toBe(302);
    await page.selectOption("#share-org", "none");
    await soon(() => signedIn(closed.address)).toBe(403);
    await press("Escape");
    await access();
    await setPublic(true);
    expect(await asked()).toBe("");
    expect(await stranger(open.address)).toBe(302);
    expect(await signedIn(open.address)).toBe(200);
  });

  test("a share link opens the document for whoever opens it signed in, and it is theirs at its own address from then on; a link that is none says so in place", async () => {
    const made = await runTool<{ link: string }>(root, "share_document", { document: closed.id, login: "/s", role: "viewer" });
    expect(made.status).toBe(200);
    expect(await signedIn(closed.address)).toBe(403);
    // Cy opens the link: the page sends its token and goes on to the document's own address, which has no token.
    await page.goto((made.result?.link ?? "").replace("/s/#", `/s/?user=${cy}#`));
    await page.waitForURL((u) => u.pathname == closed.address);
    expect(page.url()).toBe(`${root}${closed.address}?user=${cy}`);
    expect(await signedIn(closed.address)).toBe(200);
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
    // Reset link asks first; Confirm reset makes a new link, and the old one opens nothing.
    await page.click("#share .link-act:text-is('Reset link')");
    expect([await hint(), await page.isVisible("#share .link-act:text-is('Confirm reset')")]).toEqual(["Old links stop working.", true]);
    await page.click("#share .link-act:text-is('Confirm reset')");
    await soon(hint).toBe("Link reset.");
    const reset = await page.textContent("#share .link-url");
    expect([reset != link, await page.isVisible("#share .link-act:text-is('Confirm reset')")]).toEqual([true, false]);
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
    await page.context().addCookies([out]);
    await page.goto(made.result!.link);
    await page.waitForURL((u) => u.pathname == closed.address);
    expect(page.url()).toBe(root + closed.address);
    await soon(() => page.locator("#frame").count()).toBe(1);
    expect(await page.locator('meta[name="erga-base"], meta[name="erga-llm-token"]').count()).toBe(0);
    expect(await direct()).toBe(200);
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
