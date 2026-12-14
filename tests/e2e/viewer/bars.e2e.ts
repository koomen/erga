// Erga's bars over a document, beside the reader's journey (reader.e2e.ts, which reached the suite's end alone: the
// gate's run took as long as it did): the grip folds them; a reader and someone signed out have the buttons that apply
// to them in the owner's places; the breadcrumbs name a deck and a page that isn't the document's own; every app page
// has Connect an agent in its bar; a control's label reads over the agent's messages and the document's text.
//
// V4, budget 9.5 s (tests/e2e/budget.ts). The risk it covers: The grip folds more than one document, or hover and tap
// show more than the quick actions. A reader or someone signed out lacks Erga's bars, or has a button that doesn't
// apply to them, or one out of the owner's place. A deck's breadcrumb or a page's last crumb has the wrong name, or
// loses it on a link or Back. An app page has no Connect an agent, or its token reaches more than the person's
// documents. A control's label can't be read over the agent's messages or a document's text, in light or dark, or
// crosses the side of its pane. A page's CSS, or a bar that another release made and a reload kept, changes the
// breadcrumbs. On a phone, upright or on its side, the title is cut instead of the bar's buttons going under More, More
// lacks Find, a row of More or a menu it opens is not under it, a button or Find's is less than a finger's 44 px, a
// role's whole name does not fit Share's menu, or Export shows a key. With a mouse on a wider window a long title takes
// Share or another button into More.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, journey, servers, test, until, type Page } from "../helpers/fixtures";
import { agentPrompt } from "../../../client/common/agent-prompt";
import { runTool } from "../helpers/tools";
import { bars, editorUp, fast, follow, GLASS, headerJourney, inWay, openViewer, site, styled, way, where, type Box } from "./viewer";
import { clickOn, pressOn } from "../helpers/press";
import { agentOn, answered, paneOpen, say, script } from "../agent/panel";

const s = await servers.main();

// A control's hover label as a person sees it over what is under it (client/inline/tip.css): two pictures of the
// label's place, one with the pointer on the control and one without, and what they show.
type Rgb = [number, number, number];

const luminance = ([r, g, b]: Rgb) => {
  const lin = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
};
const contrast = (a: Rgb, b: Rgb) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

/** The pixels of the window's part `clip`, row by row. */
async function picture(page: Page, clip: { x: number; y: number; width: number; height: number }) {
  const png = (await page.screenshot({ clip })).toString("base64");
  const data = await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d")!;
    g.drawImage(bmp, 0, 0);
    return Array.from(g.getImageData(0, 0, bmp.width, bmp.height).data);
  }, png);
  const px: Rgb[] = [];
  for (let i = 0; i < data.length; i += 4) px.push([data[i], data[i + 1], data[i + 2]]);
  return px;
}

/** The most common colour of `px`. */
function groundOf(px: Rgb[]): Rgb {
  const counts = new Map<string, number>();
  for (const p of px) counts.set(p.join(), (counts.get(p.join()) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])[0][0]
    .split(",")
    .map(Number) as Rgb;
}

/**
 * The label of `selector` as it shows under it, over the page: its place (centred under the control, 6px below, moved by
 * --tip-shift; 3px in from its edges: its corners and its shadow are not its ground), with the pointer on the control
 * and without. `under`: whether something shows in that place without it (text or a picture: its strongest contrast
 * with the ground there); `text`: its words' contrast with its own ground; `through`: the share of what is under it that
 * still shows through, as it was (0: none); `tone`: its ground's luminance (0 black, 1 white).
 */
export async function labelOver(page: Page, selector: string) {
  const el = page.locator(selector);
  const box = (await el.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await until(() => el.evaluate((e) => getComputedStyle(e, "::after").opacity == "1"), 2_000, `${selector}'s label`);
  const place = await el.evaluate((e) => {
    const r = e.getBoundingClientRect(),
      cs = getComputedStyle(e, "::after"),
      [w, h] = [parseFloat(cs.width), parseFloat(cs.height)],
      shift = parseFloat(e.style.getPropertyValue("--tip-shift")) || 0;
    return { x: r.left + r.width / 2 - w / 2 + shift, y: r.bottom + 6, w, h };
  });
  const clip = { x: place.x + 3, y: place.y + 3, width: place.w - 6, height: place.h - 6 };
  const shown = await picture(page, clip);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height + 200);
  await until(() => el.evaluate((e) => getComputedStyle(e, "::after").opacity == "0"), 2_000, `${selector}'s label gone`);
  const bare = await picture(page, clip);
  const [ground, bareGround] = [groundOf(shown), groundOf(bare)];
  const beneath = bare.flatMap((p, i) => (contrast(p, bareGround) > 1.5 ? [i] : []));
  return {
    under: Math.max(...bare.map((p) => contrast(p, bareGround))),
    text: Math.max(...shown.map((p) => contrast(p, ground))),
    through: beneath.filter((i) => contrast(shown[i], bare[i]) < 1.5).length / Math.max(1, beneath.length),
    tone: luminance(ground),
  };
}

journey("Erga's bars over a document, for its owner, a reader and someone signed out", () => {
  let page: Page, doc: Awaited<ReturnType<typeof site>>;
  /** The owner's bars in the viewer, on a desktop. */
  let owner: Record<string, Box>;
  /** From the grip's step on, the shell's animations play 8 times as fast: each check is of where they end. */
  let slow: () => Promise<void>;
  /** The document's title in the breadcrumbs, as the editor shows it; null while the viewer's shows. */
  const editorCrumb = () =>
    page.evaluate(() => {
      const e = document.getElementById("doc-title-text");
      return e?.checkVisibility() ? (e.textContent?.trim() ?? null) : null;
    });

  test("the owner's bars over a page in a folder, then the blog in the editor", async ({ tab }) => {
    page = tab.page;
    // (Strict, for the whole journey: a request that the server refuses fails the step.)
    tab.strict = true;
    doc = await site(s);
    await openViewer(page, `${doc.address}/blog`);
    await expect.poll(async () => (await styled(page))?.h1).toBe("The blog");
    owner = (await bars(page, "view")).parts;
    // The grip's step starts where the reader's journey left it: the blog's page in the editor, by the pencil.
    await clickOn(page, ".erga-edit-button");
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
  });

  test("Click to fold one document on desktop. On phones drag to fold and tap for quick actions.", async () => {
    const shown = async (mode: "view" | "edit") => Object.keys((await bars(page, mode)).parts);
    await headerJourney(page, `${doc.address}/blog`, s);
    slow = await fast(page);
    await expect.poll(async () => (await styled(page))?.h1).toBe("The blog");
    // (A phone's width: the trail would not show whole beside every button, so the less used ones are in More.)
    await expect.poll(() => shown("view")).toEqual(["left", "right", "edit", "more", "me"]);
    await expect
      .poll(
        async () => {
          const open = (await bars(page, "view")).parts;
          return open.left.r <= open.right.l - 7.5;
        },
        { message: "the breadcrumbs' bar ends before the buttons' bar" }
      )
      .toBe(true);
    const atRest = (await bars(page, "view")).parts;
    const me = atRest.me;
    // Tapping the avatar opens only the account menu; tapping it again closes it. Quick actions stay open.
    await pressOn(page, ".erga-account-btn");
    expect(await page.evaluate(() => !document.querySelector<HTMLElement>(".erga-account-menu")!.hidden)).toBe(true);
    expect((await bars(page, "view")).parts.me, "the avatar stays where it is").toEqual(me);
    await pressOn(page, ".erga-account-btn");
    expect(await page.evaluate(() => document.querySelector<HTMLElement>(".erga-account-menu")!.hidden)).toBe(true);
    expect(await shown("view")).toEqual(["left", "right", "edit", "more", "me"]);
    // ?edit opens the editor as the page loads, with quick actions open.
    await page.goto(`${doc.address}/blog?edit`);
    await expect.poll(async () => `${await where(page)} ${await editorUp(page)}`).toBe(`${doc.path}/blog?edit true`);
    await expect.poll(() => shown("edit")).toEqual(["left", "right", "edit", "more", "me"]);
    const edit = (await bars(page, "edit")).parts;
    expect(edit.me, "me").toEqual(atRest.me);
    expect([edit.left.l, edit.left.t, edit.left.b]).toEqual([atRest.left.l, atRest.left.t, atRest.left.b]);
  });

  test("a reader always has Erga's bars, as an editor has; a reader and someone signed out have the buttons that apply to them in the owner's places", async ({
    tab,
  }) => {
    await page.setViewportSize({ width: 1200, height: 760 });
    const share = (args: object) => runTool(s.root, "share_document", { document: doc.id, ...args });
    expect((await share({ login: "*", role: "viewer" })).ok).toBe(true);
    expect((await share({ login: "ed", role: "editor" })).ok).toBe(true);
    /** Whether `who` sees the buttons' bar. */
    const view = async (who: string) => {
      await page.goto(`${doc.address}?user=${who}`);
      await expect.poll(async () => (await styled(page))?.h1).toBe("Field guide");
      return page.evaluate(() => !!document.querySelector(".erga-view-buttons")?.getClientRects().length);
    };
    // The viewer always shows the bars. A reader: no pencil; Share with an agent, Documents and the avatar where the
    // owner has them.
    expect(await view("ed"), "an editor").toBe(true);
    expect(await view("reader"), "a reader").toBe(true);
    const reader = await bars(page, "view");
    expect(reader.glass).toEqual([GLASS, GLASS]);
    expect(Object.keys(reader.parts)).toEqual(["left", "right", "full", "zoom", "export", "clone", "agent", "documents", "me"]);
    for (const part of ["agent", "documents", "me"] as const) expect(reader.parts[part], part).toEqual(owner[part]);
    // Pete: "they either see the top-level document or the top-level and subpage". No logo and no Documents before it.
    expect(
      await page.evaluate(() =>
        [...document.querySelectorAll(".erga-crumbs > :not(.erga-grip, .erga-sep, [hidden])")].map((e) => e.textContent!.trim())
      )
    ).toEqual(["Field guide"]);
    // Signed out, by its share link (where the admin lets that): the sign-in circle where the avatar is.
    const cookie = `erga_signed_out_${new URL(s.root).port}`;
    expect((await runTool(s.root, "set_access", { action: "signed_out", on: true })).ok).toBe(true);
    const link = (await share({ login: "/s", role: "viewer" })).result.link as string;
    await page.context().addCookies([{ name: cookie, value: "1", url: s.root }]);
    try {
      await page.goto(link);
      await expect.poll(async () => (await styled(page))?.h1).toBe("Field guide");
      const out = await bars(page, "view");
      expect(out.glass).toEqual([GLASS, GLASS]);
      expect(Object.keys(out.parts)).toEqual(["left", "right", "full", "zoom", "export", "clone", "agent", "me"]);
      expect(out.parts.me).toEqual(owner.me);
    } finally {
      await page.context().clearCookies();
      // (The link's page asks ls first, as someone signed in: signed out that is a 401, and then the link opens it.)
      tab.errors.splice(0, tab.errors.length, ...tab.errors.filter((e) => !/status of 401/.test(e)));
      expect((await share({ login: "/s", role: "none" })).ok).toBe(true);
      expect((await share({ login: "*", role: "none" })).ok).toBe(true);
      expect((await runTool(s.root, "set_access", { action: "signed_out", on: false })).ok).toBe(true);
    }
  });

  // A folder on disk had its <title>, "A deck", or "Untitled" in the viewer's breadcrumbs.
  test("a deck's breadcrumb says its first heading, Launch plan, in the viewer and in the editor", async () => {
    await page.goto((await s.fixture("slides")).address);
    await expect
      .poll(() => page.evaluate(() => document.querySelector(".erga-crumbs .erga-here > span")?.textContent?.trim() ?? null))
      .toBe("Launch plan");
    await clickOn(page, ".erga-edit-button");
    await expect.poll(editorCrumb).toBe("Launch plan");
  });

  // The template agents on a phone (2026-12-13): Find needed a keyboard; the icons cut a deck's title to "Li…"; Share
  // cut its roles to "Can com"; Export said "Print ⌘P" with no keyboard. The deck in the editor, with a finger.
  test("with a finger on a phone, the title shows whole, and More has Find, Share with whole role names and Export with no keys, each a finger's 44 px", async () => {
    const was = page.viewportSize()!;
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const tap = async (sel: string) => {
      const b = (await page.locator(sel).first().boundingBox())!;
      const touchPoints = [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    /** What a finger meets 21 px above, below, left and right of the middle of each match: all of it is that one. */
    const finger = (sel: string) =>
      page.evaluate(
        (sel) =>
          [...document.querySelectorAll<HTMLElement>(sel)]
            .filter((e) => e.checkVisibility())
            .map((e) => {
              const r = e.getBoundingClientRect(),
                x = r.left + r.width / 2,
                y = r.top + r.height / 2;
              return [
                [x, y - 21],
                [x, y + 21],
                [x - 21, y],
                [x + 21, y],
              ].every(([px, py]) => e.contains(document.elementFromPoint(px, py)));
            }),
        sel
      );
    for (const size of [
      { width: 390, height: 844 },
      { width: 844, height: 390 },
    ]) {
      await page.setViewportSize(size);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const t = document.getElementById("doc-title-text")!;
            return [t.textContent, t.scrollWidth <= t.clientWidth, document.getElementById("btn-more")!.checkVisibility()];
          })
        )
        .toEqual(["Launch plan", true, true]);
      await expect.poll(async () => (await finger(".erga-bar-r :is(.erga-view-button, .icon-btn)")).join()).toMatch(/^true(,true)+$/);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const rows = () => page.locator('#more-menu [role="menuitem"]').allTextContents();
    // By keys: Enter opens it on its first row, ↑ goes round to the last, Esc closes it on More. A tap off it closes it.
    const focused = () => page.evaluate(() => document.activeElement?.textContent || document.activeElement?.id);
    await page.focus("#btn-more");
    await page.keyboard.press("Enter");
    await expect.poll(focused).toBe("Find in document");
    await page.keyboard.press("ArrowUp");
    await expect.poll(focused).toBe("Documents");
    await page.keyboard.press("Escape");
    await expect.poll(focused).toBe("btn-more");
    await tap("#btn-more");
    await expect.poll(() => page.isVisible("#more-menu")).toBe(true);
    // (A tap on the agent's button: a tap in the page's frame is a blur, another way out.)
    await tap("#agent-fab");
    await expect.poll(() => page.isVisible("#more-menu")).toBe(false);
    await pressOn(page, "#agent-close");
    await expect.poll(() => page.evaluate(() => document.body.classList.contains("agent-open"))).toBe(false);
    await expect.poll(() => finger("#btn-more")).toEqual([true]);
    await tap("#btn-more");
    await expect
      .poll(rows)
      .toEqual(["Find in document", "Full screen", "Export", "Document settings", "Share this page", "Connect an agent", "Documents"]);
    expect(await finger('#more-menu [role="menuitem"]')).toEqual(Array(7).fill(true));
    // Find: its bar, the keys in its field, a match counted; its buttons a finger's.
    await tap('#more-menu [role="menuitem"]:has-text("Find in document")');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("erga-find-input");
    await page.keyboard.type("plan");
    await expect.poll(() => page.locator("#erga-find-count").textContent()).toBe("1 of 1");
    expect(await finger(".erga-find-btn")).toEqual([true, true, true]);
    await tap("#erga-find-close");
    await expect.poll(() => page.isVisible("#erga-find")).toBe(false);
    // Share: each role's menu as wide as its longest name at its size, and a finger's.
    await tap("#btn-more");
    await tap('#more-menu [role="menuitem"]:has-text("Share this page")');
    await expect.poll(() => page.isVisible("#sharing")).toBe(true);
    const roles = () =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLSelectElement>("#sharing select.role")]
          .filter((e) => e.checkVisibility())
          .map((e) => {
            const s = getComputedStyle(e),
              g = new OffscreenCanvas(1, 1).getContext("2d")!;
            g.font = `${s.fontSize} ${s.fontFamily}`;
            const words = Math.max(...[...e.options].map((o) => g.measureText(o.text).width));
            return words + parseFloat(s.paddingLeft) + parseFloat(s.paddingRight) <= e.clientWidth && e.offsetHeight >= 44;
          })
      );
    await expect.poll(roles).toEqual([true, true, true]);
    await page.keyboard.press("Escape");
    await expect.poll(() => page.isVisible("#sharing")).toBe(false);
    // Document settings on its side with the agent's panel open, the bar folded (upright they are a sheet at the
    // bottom): under More, inside the window.
    await page.setViewportSize({ width: 844, height: 390 });
    await tap("#agent-fab");
    await expect.poll(() => page.evaluate(() => document.body.classList.contains("agent-open"))).toBe(true);
    await expect.poll(() => page.locator(".erga-bar-r.erga-fold").count()).toBe(1);
    await tap("#btn-more");
    await tap('#more-menu [role="menuitem"]:has-text("Document settings")');
    await expect
      .poll(async () => {
        const [m, b] = await Promise.all(["#btn-more", "#doc-settings"].map((q) => page.locator(q).boundingBox()));
        return !!m && !!b && b.x >= 0 && Math.abs(b.x + b.width - (m.x + m.width)) <= 6;
      })
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect.poll(() => page.isVisible("#doc-settings")).toBe(false);
    await pressOn(page, "#agent-close");
    await expect.poll(() => page.evaluate(() => document.body.classList.contains("agent-open"))).toBe(false);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => finger("#btn-more, #btn-edit")).toEqual([true, true]);
    // Export: under More, named for what each does, and no key to press.
    await tap("#btn-more");
    await tap('#more-menu [role="menuitem"]:has-text("Export")');
    await expect
      .poll(() => page.locator("#export-menu").innerText())
      .toBe(
        "Print or save as PDF\nOpens the print dialog for this page, without Erga's bars\nDownload as ZIP\nEvery page and its files, to open offline"
      );
    const [more, menu] = await Promise.all(["#btn-more", "#export-menu"].map(async (q) => (await page.locator(q).boundingBox())!));
    expect(menu.y - (more.y + more.height)).toBe(8);
    await page.keyboard.press("Escape");
    // Your avatar's menu: Go to… with no key either.
    await tap(".me-slot .avatar");
    await expect.poll(() => page.locator("#account-go").innerText()).toBe("Go to…");
    await page.keyboard.press("Escape");
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await cdp.detach();
    await page.setViewportSize(was);
  });

  // The release's live check (2026-12-14): at 1100 px with a mouse, a long title folded Share into More. The fold is
  // for a phone or a finger; with a mouse the title ends in an ellipsis, and every button stays where it was.
  test("at 1100 px with a mouse and the agent's panel open, a long title ends in an ellipsis and the bar keeps Share, with no More", async () => {
    const made = await runTool<{ address: string }>(s.root, "create_document", {
      title: "Quarterly planning notes for the whole team, with the dates of each review",
      files: { "index.html": "<h1>Plan</h1><p>Words.</p>" },
    });
    const was = page.viewportSize()!;
    await openViewer(page, `${s.root}${made.result!.address}?edit`, { width: 1100, height: 800, agent: true });
    // The agent's panel open, as on a first visit: the breadcrumbs start right of it. (The pointer then over the bars:
    // the quick actions come out, as for a hand on the mouse.)
    if (!(await page.evaluate(() => document.body.classList.contains("agent-open")))) await clickOn(page, "#agent-fab");
    await expect.poll(() => page.evaluate(() => document.body.classList.contains("agent-open"))).toBe(true);
    await page.mouse.move(1000, 30);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const t = document.getElementById("doc-title-text")!;
          const shows = (id: string) => !!document.getElementById(id)?.checkVisibility();
          const ready = document.body.classList.contains("erga-editor-ready") && t.textContent!.startsWith("Quarterly");
          return [ready, t.scrollWidth > t.clientWidth, shows("btn-settings"), shows("btn-share"), shows("btn-more")];
        })
      )
      .toEqual([true, true, true, true, false]);
    await pressOn(page, "#agent-close");
    await expect.poll(() => page.evaluate(() => document.body.classList.contains("agent-open"))).toBe(false);
    await page.setViewportSize(was);
  });

  // Pete: on a page of the document other than its own, the breadcrumbs said only the document's title.
  test("a page other than the document's own: a last crumb with its name (its first heading, <title> or file name) follows the links and Back, viewing and editing; the pages open from it; the document's title is a link to its own page", async () => {
    const LONG = "A field guide to the owls of the northern forests, at night and in the day, with their calls";
    const made = await runTool<{ id: string; address: string }>(s.root, "create_document", {
      title: "Crumbs of a site",
      files: {
        "index.html": `<title>Home</title><h1>Home</h1><p><a href="guide/">Next</a></p>`,
        "guide/index.html": `<title>Guide's tab</title><h1>${LONG}</h1><p><a href="../notes.html">Next</a></p>`,
        "notes.html": `<title>Notes</title><p>No heading. <a href="plain-page.html">Next</a></p>`,
        "plain-page.html": `<p>Nothing to name it.</p>`,
      },
    });
    expect(made.error).toBeUndefined();
    const at = made.result!.address;
    /** The last crumb: its words, and whether an ellipsis cuts them; null while it isn't shown. */
    const sub = () =>
      page.evaluate(() => {
        const c = document.querySelector(".erga-crumbs .erga-sub"),
          t = c?.querySelector("span");
        return c && t && getComputedStyle(c).display != "none" ? [t.textContent, t.scrollWidth > t.clientWidth] : null;
      });
    const home = () => until(() => page.evaluate((a) => location.pathname == a, at), 5000, "the title goes to the document's own page");
    await page.goto(s.root + at);
    await expect.poll(sub, { message: "the document's own page: no last crumb" }).toBe(null);
    await follow(page, "Next");
    await expect.poll(sub).toEqual([LONG, true]);
    expect(await where(page)).toBe(`${at}/guide`);
    const carets = () =>
      page.$$eval(".erga-crumbs [class$=caret]", (a) => a.filter((c) => c.checkVisibility()).map((c) => c.parentElement!.textContent));
    expect(await carets()).toEqual([LONG]);
    await follow(page, "Next");
    await expect.poll(sub).toEqual(["Notes", false]);
    await follow(page, "Next");
    await expect.poll(sub).toEqual(["plain-page", false]);
    await page.goBack();
    await expect.poll(sub).toEqual(["Notes", false]);
    await clickOn(page, ".erga-sub");
    await until(() => page.evaluate(() => !!document.querySelector('#erga-tree .et-row[data-path="index.html"]')), 5000, "the pages open");
    await page.keyboard.press("Escape");
    await clickOn(page, ".erga-here:not(.erga-sub)");
    await home();
    expect(await carets()).toEqual(["Crumbs of a site"]);
    await expect.poll(sub).toBe(null);

    // Editing (the pencil, from the next page): the same crumb, which follows the editor's own moves between pages.
    await follow(page, "Next");
    await expect.poll(sub).toEqual([LONG, true]);
    await clickOn(page, ".erga-edit-button");
    await until(() => editorUp(page), 10_000, "the editor is up");
    await expect.poll(sub).toEqual([LONG, true]);
    await clickOn(page, ".erga-sub");
    const plain = '#pages .et-row[data-path="plain-page.html"] .et-name';
    await until(() => page.evaluate((p) => !!document.querySelector(p), plain), 5000, "the pages open");
    await clickOn(page, plain);
    await expect.poll(sub).toEqual(["plain-page", false]);
    expect(await carets()).toEqual(["plain-page"]);
    await clickOn(page, "#doc-title-text");
    await home();
    await expect.poll(sub).toBe(null);
    expect(await page.evaluate(() => document.getElementById("pages")!.hidden)).toBe(true);
  });

  // Pete: in the editor, after a release, the bar said "erga › Documents ›" in the browser's own type before the
  // document: the bar as the release before had made it, which the reload had put back (client/inline/viewer-editing-body.ts).
  test("the breadcrumbs on a page with a hash route and CSS against everything are as on a plain page, viewing and editing; a reload in the editor puts the kept bar back only where this release made the same bar", async () => {
    const HOSTILE = `<style>*{font:700 30px serif!important;letter-spacing:9px!important;color:purple!important}a,a:visited{color:purple!important}nav,span,button{display:block!important;background:red!important}</style>`;
    const made = await runTool<{ address: string }>(s.root, "create_document", {
      title: "Offsite",
      files: {
        "index.html": `<h1>Home</h1>`,
        "plain/index.html": `<h1>Cases</h1>`,
        "erp/index.html": `${HOSTILE}<h1 id="h">Cases</h1><script>addEventListener("hashchange", () => (h.title = location.hash))</script>`,
      },
    });
    expect(made.error).toBeUndefined();
    const at = s.root + made.result!.address;
    /** Each crumb that shows: its words and type (its kind's name is the editor's own, editing). */
    const crumbs = () =>
      page.$$eval(".erga-crumbs > *", (a) =>
        a
          .filter((c) => c.checkVisibility())
          .map((c) => {
            const st = getComputedStyle(c.querySelector("span") ?? c);
            return [c.textContent!.trim(), st.font, st.color, st.letterSpacing, getComputedStyle(c).backgroundColor].join(" | ");
          })
      );
    const look = async (url: string) => {
      await page.goto(url);
      await expect.poll(async () => (await crumbs()).length).toBe(3);
      // (Its colours settled: the document's crumb fades to its own on another page.)
      await page.waitForFunction(() => !document.querySelector(".erga-crumbs")!.getAnimations({ subtree: true }).length);
      return crumbs();
    };
    const plain = await look(`${at}/plain`);
    expect(plain[0]).toContain("Offsite");
    expect(await look(`${at}/erp#/cases/onboarding?c=I12200`)).toEqual(plain);
    // (Into the editor with the pencil: the page as the viewer had it is the one kept.)
    await clickOn(page, ".erga-edit-button");
    await until(() => editorUp(page), 10_000, "the editor is up");
    await expect.poll(crumbs).toEqual(plain);
    /** The bars' first frame after a reload: whether the kept bar came back, or the server's own stayed. */
    await page.addInitScript(() => {
      const navs: Element[] = ((window as unknown as { navs: Element[] }).navs = []);
      new MutationObserver((ms) => {
        for (const m of ms) for (const n of m.addedNodes) if ((n as Element).id == "nav-documents") navs.push(n as Element);
      }).observe(document, { childList: true, subtree: true });
    });
    const reload = async () => {
      await page.reload();
      await until(() => editorUp(page), 10_000, "the editor is up again");
      return page.evaluate(() => (window as unknown as { navs: Element[] }).navs.length);
    };
    // The same release: the bar comes back as it was, from the first frame.
    expect(await reload(), "the kept bar is put back").toBe(2);
    // A tab that an older release made, with the bar it made then: the reload shows this release's bar.
    await page.evaluate(() => {
      const nav = document.getElementById("nav-documents")!;
      nav.insertAdjacentHTML(
        "afterbegin",
        `<a class="erga-brand nav-brand" id="nav-brand" href="/documents"><span>erga</span></a><span class="erga-sep">›</span><a class="erga-crumb nav-back" id="nav-back" href="/documents"><span>Documents</span></a><span class="erga-sep">›</span>`
      );
      // (The shape the older release made it in.)
      const made = (window as { ergaMade?: Record<string, string> }).ergaMade;
      if (made) made["nav-documents"] = "NAV#nav-documents.erga-crumbs A#nav-brand.erga-brand";
    });
    expect(await reload(), "the older release's bar is not put back").toBe(1);
    expect(await page.$$(".erga-brand, .nav-back")).toEqual([]);
  });

  test("every app page has Connect an agent in its bar: on Documents its MCP prompt opens Documents, and its token is for the person's documents", async () => {
    // Outside a document the pane keeps its width on the left.
    await page.evaluate(() => localStorage.setItem("erga:layout:v1", JSON.stringify({ order: ["doc", "agent"], agentWidth: 440 })));
    await page.goto(`${s.root}/documents`);
    expect(
      await page.evaluate(() => {
        localStorage.removeItem("erga:layout:v1");
        return [document.documentElement.style.getPropertyValue("--agent-w"), document.body.classList.contains("agent-right")];
      })
    ).toEqual(["440px", false]);
    await expect.poll(() => page.locator(".agent-resize").count()).toBe(1);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: s.root });
    await clickOn(page, ".erga-agent-share");
    await pressOn(page, inWay("mcp", ".head"));
    await pressOn(page, inWay("mcp", ".copy"));
    await expect.poll(() => way(page, "mcp").locator(".copy").textContent()).toBe("Copied ✓");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(agentPrompt("/documents", s.root));
    expect(await way(page, "token").locator(".head span span").textContent()).toBe("Give your agent a temporary token for your documents.");
    await page.goto(`${s.root}/admin`);
    await clickOn(page, "#btn-share");
    expect(await way(page, "token").locator(".head span span").textContent()).toBe(
      "With this temporary admin token, your agent can change server settings and user access without asking you to approve each change."
    );
  });
  test("a control's label is a pill that reads over the agent's messages and the document's text, light and dark, and stays inside the pane", async () => {
    // A document of text that follows the system's light or dark, and the agent's pane at the window's right, where its
    // last control's label would cross the edge.
    const dir = join(s.scratch, "docs", "label-notes");
    mkdirSync(dir, { recursive: true });
    // (One paragraph of close lines: text under every place of the bar's labels.)
    const text = `<p>${"The field team walked the north plots at dawn and wrote down what they saw, plot by plot, before the heat came up. ".repeat(30)}</p>`;
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head><title>Notes</title><style>body { font: 18px/1.3 Georgia, serif; margin: 0 auto; max-width: 40rem; color: #1c1c1f; background: #fff; }
@media (prefers-color-scheme: dark) { body { color: #e4e8ee; background: #12161d; } }</style></head><body>${text}</body></html>`
    );
    const address = await s.open(dir);
    await page.evaluate(() => localStorage.setItem("erga:layout:v1", JSON.stringify({ order: ["doc", "agent"], agentWidth: 440 })));
    await page.goto(`${address}?edit`);
    await expect.poll(() => editorUp(page)).toBe(true);
    if (!(await paneOpen(page))) await clickOn(page, "#agent-fab");
    await agentOn(page);
    const reply = [
      "Every row agrees with the harbour master's book but one.",
      ...Array(30).fill("The Thursday evening low water is off by ten minutes."),
    ].join(" ");
    await say(page, script("Check the tide table against the harbour master's book, please", [{ text: reply }]));
    await answered(page, reply);
    // The pane's log and the document scrolled, so their text runs under the controls.
    for (const at of ["#agent-log", "#frame"]) {
      const b = (await page.locator(at).boundingBox())!;
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await page.mouse.wheel(0, 300);
    }
    const still = () =>
      page.evaluate(() => document.getAnimations().every((a) => a.playState != "running" || a.effect?.getTiming().iterations == Infinity));
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await until(still, 3_000, "the page still");
      for (const control of ["#agent-reset", "#btn-export"]) {
        const label = await labelOver(page, control);
        const what = `${control}, ${scheme}: ${JSON.stringify(label)}`;
        expect(label.under, `${what}: text under its place`).toBeGreaterThan(3);
        expect(label.text, `${what}: its words against its ground`).toBeGreaterThan(4.5);
        expect(label.through, `${what}: what is under it shows through`).toBeLessThan(0.3);
        expect(scheme == "dark" ? label.tone < 0.1 : label.tone > 0.8, `${what}: a ground of the page's tone`).toBe(true);
      }
    }
    await page.emulateMedia({ colorScheme: null });
    // From the keys too: Tab onto the pane's last control shows its label, moved in to 8px from the pane's right side,
    // which cuts off what overflows it.
    await page.focus("#agent-reset");
    await page.keyboard.press("Tab");
    await until(
      () => page.evaluate(() => getComputedStyle(document.activeElement!, "::after").opacity == "1"),
      2_000,
      "the label of the focused control"
    );
    const edge = await page.evaluate(() => {
      const e = document.activeElement as HTMLElement,
        cs = getComputedStyle(e, "::after"),
        r = e.getBoundingClientRect(),
        shift = parseFloat(e.style.getPropertyValue("--tip-shift"));
      return { id: e.id, shift, right: r.left + r.width / 2 + parseFloat(cs.width) / 2 + shift };
    });
    const pane = (await page.locator(".agent-glass").boundingBox())!;
    expect(
      edge.id == "agent-close" && edge.shift < 0 && edge.right <= pane.x + pane.width - 7.5,
      `${JSON.stringify(edge)} in ${JSON.stringify(pane)}`
    ).toBe(true);
    await page.evaluate(() => localStorage.removeItem("erga:layout:v1"));
    await slow();
  });
});
