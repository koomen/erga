// The live check of who shares a document (deploy/live/checks.ts, "editors-share"): ada shares a new document with Bob
// as an editor by name. In Bob's editor the Share card has the form: he may share it, and his page's own
// share_document gives Cy the viewer's role. Ada lets editors share no more (share_document editors_share): Bob's
// open card becomes the one line by itself, his share is refused with the same words, and what he shared stays. Ada
// lets them again, and his card has the form again. The check changes no setting of the server: the document is its
// own, and the switch is the document's.

import type { Page } from "playwright-core";
import type { FrameCheckDeps, FrameCheckOk } from "./frames.ts";

const fail = (note: string): FrameCheckOk => ({ ok: false, note });
const OWNER_ONLY = "Only the owner can share this document.";

export async function checkEditorsShare(c: FrameCheckDeps): Promise<FrameCheckOk> {
  const d = await c.newDoc("editors-share");
  const context = await c.fresh();
  try {
    await c.tool("share_document", { document: d.id, login: "bob", role: "editor" });
    const { page } = await c.signIn(context, "bob", "/documents");
    await c.gotoPage(page, `${c.origin}${d.address}?edit`);
    /** Bob's own share, as his page sends it: the status, and the refusal's words. */
    const shares = async (login: string, role: string) => {
      const r = await page.request.post(`${c.origin}/api/tools/share_document`, {
        headers: { Origin: c.origin },
        data: { document: d.id, login, role },
      });
      return `${r.status()} ${((await r.json().catch(() => ({}))) as { error?: string }).error ?? ""}`.trim();
    };
    /** Who the document is shared with, as ada's tools say it. */
    const withNow = async () =>
      (await c.tool<{ access?: { permissions?: { login: string; role: string }[] } }>("ls", { document: d.id })).access?.permissions
        ?.map((p) => `${p.login}:${p.role}`)
        .join(" ") ?? "";
    const card = () => shown(page);

    await page.locator("#btn-share").click();
    if (!(await c.until(async () => ((await card()).form ? true : null))))
      return fail(`Bob, an editor by name, has no form in his Share card: ${JSON.stringify(await card())}`);
    const gave = await shares("cy", "viewer");
    if (gave != "200") return fail(`Bob's share with Cy answered ${gave}`);

    await c.tool("share_document", { document: d.id, editors_share: false });
    const locked = await c.until(async () => ((await card()).line == OWNER_ONLY ? true : null));
    if (!locked) return fail(`with the switch off, Bob's open card did not become the one line: ${JSON.stringify(await card())}`);
    const refused = await shares("cy", "editor");
    if (refused != `403 ${OWNER_ONLY}`) return fail(`with the switch off, Bob's share answered ${refused}`);
    const kept = await withNow();
    if (!kept.includes("cy:viewer")) return fail(`what Bob shared did not stay as it was: ${kept}`);

    await c.tool("share_document", { document: d.id, editors_share: true });
    if (!(await c.until(async () => ((await card()).form ? true : null))))
      return fail(`with the switch on again, Bob's card has no form: ${JSON.stringify(await card())}`);
    return {
      ok: true,
      note: "Bob shared it with Cy; with the owner's switch off his card was the one line and his share got 403; on again, the form",
    };
  } finally {
    await context.close().catch(() => {});
  }
}

/** What the editor's Share card shows: whether its form is there, and the line for who may not share. */
const shown = (page: Page) =>
  page.evaluate(() => {
    const sees = (id: string) => {
      const e = document.getElementById(id);
      return !!e && !e.hidden && e.getClientRects().length > 0;
    };
    return { form: sees("sharing-add"), line: sees("sharing-locked") ? document.getElementById("sharing-locked")!.innerText.trim() : "" };
  });
