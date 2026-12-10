// The live check of the Share dialog's link row (deploy/live/checks.ts, "share-dialog"): on the documents list, ada
// opens a new document's Share dialog and drives its share link as a person does: Can view makes a link, Copy link
// copies it, Reset link asks and then makes a new one with the same role, and No access asks and then ends it. After
// each step the server (ls) has what the dialog shows. The check changes no setting of the server: where users may not
// share by link it is skipped. The link is turned off at the end, whatever happens.
// Trap: the link is a secret. A line of the report is read by agents, so no note and no error of this check has the
// token: checkShareDialog takes it out of each, as checkShareLink does (share-link.ts).

import type { Page } from "playwright-core";
import type { FrameCheckDeps, FrameCheckOk } from "./frames.ts";

const fail = (note: string): FrameCheckOk => ({ ok: false, note });
const MENU = '#share select[aria-label="Share link access"]';
const act = (text: string) => `#share .link-act:text-is('${text}')`;

export async function checkShareDialog(c: FrameCheckDeps): Promise<FrameCheckOk> {
  const tokens: string[] = [];
  const r = await check(c, tokens).catch((e) => fail(e instanceof Error ? e.message.split("\n")[0].slice(0, 300) : String(e)));
  return { ...r, note: tokens.reduce((s, t) => s.replaceAll(t, "<token>"), r.note) };
}

async function check(c: FrameCheckDeps, tokens: string[]): Promise<FrameCheckOk> {
  const sharing = await c.tool<{ publicSharing?: boolean }>("people", {}).then(
    (r) => r.publicSharing,
    () => undefined
  );
  if (sharing !== true) return { ok: null, note: "users may not share by link on this server, and the check changes no setting" };
  const d = await c.newDoc("share-dialog");
  /** The link as the server has it now: its role, and its address (each token kept, to be taken out of the notes). */
  const server = async () => {
    const { access } = await c.tool<{ access?: { link?: string | null; permissions?: { login: string; role: string }[] } }>("ls", {
      document: d.id,
    });
    const link = access?.link ?? null;
    if (link?.includes("#")) tokens.push(link.slice(link.indexOf("#") + 1));
    return { role: access?.permissions?.find((p) => p.login == "/s")?.role ?? "none", link };
  };
  const page = await c.ada.newPage();
  try {
    await c.gotoPage(page, `${c.origin}/documents`);
    const opener = page.locator(`button.share[data-id="${d.id}"]`);
    if (!(await c.until(async () => (await opener.count()) > 0 || null)))
      return fail("the new document has no Share button on ada's documents list");
    await opener.click();
    const hint = (says: string) => c.until(async () => ((await text(page, "#share-hint")) == says ? true : null));
    const shown = async () => ({
      role: await page.locator(MENU).inputValue(),
      link: (await page.locator("#share .link-box").isVisible()) ? await text(page, "#share .link-url") : null,
    });
    if (!(await c.until(async () => (await page.locator(MENU).isVisible()) || null)))
      return fail("the Share dialog shows no share link row (users may share by link)");

    // Can view: a link, the one the server has.
    await page.selectOption(MENU, "viewer");
    if (!(await hint("Link created."))) return fail(`Can view: the dialog said "${await text(page, "#share-hint")}", not "Link created."`);
    const made = await shown();
    const had = await server();
    if (!made.link || made.link != had.link || had.role != "viewer")
      return fail(`Can view: the dialog shows ${made.role} ${made.link ?? "no link"}, the server has ${had.role} ${had.link ?? "no link"}`);

    // Copy link: the clipboard has it (or, where the browser refuses the clipboard, the status line shows it).
    await c.ada.grantPermissions(["clipboard-read", "clipboard-write"], { origin: c.origin }).catch(() => {});
    await page.click(act("Copy link"));
    const copied = await c.until(async () => {
      const said = await text(page, "#share-hint");
      return said == "Copied." || said == made.link ? said : null;
    });
    if (!copied) return fail(`Copy link: the dialog said "${await text(page, "#share-hint")}"`);
    if (copied == "Copied.") {
      const clip = await page.evaluate(() => navigator.clipboard.readText()).catch(() => null);
      if (clip != null && clip != made.link) return fail("Copy link: the clipboard has another text than the link");
    }

    // Reset link asks first; Confirm reset: a new link, the same role.
    await page.click(act("Reset link"));
    if (!(await page.locator(act("Confirm reset")).isVisible())) return fail("Reset link: no Confirm reset");
    if ((await server()).link != made.link) return fail("Reset link changed the link before Confirm reset");
    await page.click(act("Confirm reset"));
    if (!(await hint("Link reset."))) return fail(`Confirm reset: the dialog said "${await text(page, "#share-hint")}", not "Link reset."`);
    const reset = await shown();
    const now = await server();
    if (!reset.link || reset.link == made.link || reset.link != now.link || now.role != "viewer" || reset.role != "viewer")
      return fail(
        `Confirm reset: the dialog shows ${reset.role} ${reset.link ?? "no link"}, the server has ${now.role} ${now.link ?? "no link"}`
      );
    if (await page.locator(act("Confirm reset")).isVisible()) return fail("Confirm reset stays on the dialog after the reset");

    // No access asks first; Confirm no access: no link.
    await page.selectOption(MENU, "none");
    if (!(await page.locator(act("Confirm no access")).isVisible())) return fail("No access: no Confirm no access");
    if ((await server()).role != "viewer") return fail("No access ended the link before Confirm no access");
    await page.click(act("Confirm no access"));
    if (!(await hint("Link invalidated.")))
      return fail(`Confirm no access: the dialog said "${await text(page, "#share-hint")}", not "Link invalidated."`);
    const gone = await server();
    const off = await shown();
    if (gone.role != "none" || gone.link || off.link || off.role != "none")
      return fail(
        `Confirm no access: the dialog shows ${off.role} ${off.link ?? "no link"}, the server has ${gone.role} ${gone.link ?? "no link"}`
      );
    return { ok: true, note: `made, copied (${copied == "Copied." ? "clipboard" : "status line"}), reset and ended from the dialog` };
  } finally {
    await c.tool("share_document", { document: d.id, login: "/s", role: "none" }).catch(() => {});
    await page.close().catch(() => {});
  }
}

const text = (page: Page, selector: string) =>
  page
    .locator(selector)
    .textContent()
    .then((t) => t ?? "")
    .catch(() => "");
