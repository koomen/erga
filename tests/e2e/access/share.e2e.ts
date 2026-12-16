// Share: who may open and edit a document, and how access is given, taken away and asked for.
//
// One owner, one document and one reader (Ada) on the shared server. Nobody but the owner opens the document; a
// viewer only looks, also in the room, where the files under editors-only/ never reach them; an editor edits, with Share off; access taken away closes the open editor; Ada
// asks for access; the owner shares from the documents list and its Share dialog. A reader has their agent in the
// viewer. The rules of access are checked with requests (`?user=`), the dialogs on the page.
// The admins' side of sharing (the Access page's switches, the share with everyone, the share link) is
// access-page.e2e.ts, on a server of its own.
//
// A2, budget 6 s (tests/e2e/budget.ts). The risk it covers: A person without access reads or edits; access taken away
// stays; a share does not arrive. An editor by name cannot share while the owner lets editors, or still has the list
// once the owner does not.
import { framed, pagesFetch } from "../helpers/pages-fetch";
import { agentClosed, expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import * as Y from "yjs";
import { joinRoom } from "../helpers/room";
import { runTool } from "../helpers/tools";
import { editorUp, firstSignIn, getter, newDoc, sent, share, shareButton, shareCard, signIn, soon, unique, watchShare } from "./access";
import { clickOn, pressOn } from "../helpers/press";

const s = await servers.main();

type Access = { permissions: { login: string; role: string }[]; requests: { login: string }[]; editorsShare: boolean };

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
    expect(list).toContain(`aria-label="Sharing: owned by ${owner}. You can view. See who has access."`);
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

  test("in the room, a viewer sees every edit and theirs reach nobody, nor storage, nor a file for editors only; made an editor, their edits and that file land", async () => {
    const host = `${root}/d/${doc.id}`;
    const notes = "editors-only/notes.txt",
      secret = "Only editors read this.";
    expect((await mine(`/d/${doc.id}/api/stored/${notes}`, { method: "PUT", body: secret })).ok).toBe(true);
    const me = await joinRoom(host, owner),
      viewer = await joinRoom(host, ada);
    /** Whether any byte of the replica's whole state holds the file's name or its text. */
    const holds = (r: Awaited<ReturnType<typeof joinRoom>>) => {
      const all = [...r.ydoc.all()].map(([, d]) => new TextDecoder().decode(Y.encodeStateAsUpdate(d))).join("");
      return all.includes(notes) || all.includes("editors read");
    };
    try {
      expect([me.str(notes), holds(me)]).toEqual([secret, true]);
      expect([viewer.str(notes), holds(viewer)]).toEqual(["", false]);
      // The owner types in it while the viewer is in the room: none of it reaches them.
      me.edit((t) => t.insert(0, "Draft: "), notes);
      viewer.insertAfter("<p>", "Viewer was here. ");
      // The viewer's edit has gone out before the owner's is made: once the room serves the owner's, it has had both.
      await until(() => sent(viewer), 2000, "the viewer's edit sent");
      me.insertAfter("<p>", "Owner was here. ");
      await until(() => viewer.str().includes("Owner was here."), 5000, "the viewer sees the owner's edit");
      // (Storage has an edit a second later: the step after the next one reads it there, with no wait.)
      await until(async () => (await served()).includes("Owner was here."), 5000, "the room serves the owner's edit");
      expect(me.str()).not.toContain("Viewer was here.");
      expect(await served()).not.toContain("Viewer was here.");
      expect(holds(viewer)).toBe(false);
      viewer.leave();
      await share(root, doc.id, ada, "editor", owner);
      const editor = await joinRoom(host, ada);
      try {
        expect(editor.str(notes)).toBe(`Draft: ${secret}`);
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
    await pressOn(page, "#sharing-add input");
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
    await pressOn(page, "#sharing-editors");
    await soon(async () => (await access()).editorsShare).toBe(false);
    await pressOn(page, "#sharing-editors");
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
