// The live check of who shares a document (deploy/live/checks.ts, "editors-share"): ada shares a new document with Bob
// as an editor by name. In Bob's editor the Share card has the form: he may share it, and his page's own
// share_document gives Cy the viewer's role. Ada lets editors share no more (share_document editors_share): Bob's
// open card becomes the one line by itself, his share is refused with the same words, and what he shared stays. Ada
// lets them again, and his card has the form again. On the lists of documents, the row's Shared cell names Bob and Cy
// to ada, and to Cy, a viewer, its owner alone. The check changes no setting of the server: the document is its own,
// and the switch is the document's.

import type { Page } from "playwright-core";
import type { FrameCheckDeps, FrameCheckOk } from "./frames.ts";

const fail = (note: string): FrameCheckOk => ({ ok: false, note });
const OWNER_ONLY = "Only the owner can share this document.";

export async function checkEditorsShare(c: FrameCheckDeps): Promise<FrameCheckOk> {
  const d = await c.newDoc("editors-share");
  const [context, hers] = [await c.fresh(), await c.fresh()];
  const list = await c.ada.newPage();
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

    // Share is in the bar, or in More's menu where the bar folds it (a phone, a finger: client/common/more.ts).
    const bar = page.locator("#btn-share:visible, #btn-more:visible").first();
    if ((await bar.getAttribute("id")) == "btn-more") {
      await bar.click();
      await page.locator('#more-menu [data-of="btn-share"]').click();
    } else await bar.click();
    if (!(await c.until(async () => ((await card()).form ? true : null))))
      return fail(`Bob, an editor by name, has no form in his Share card: ${JSON.stringify(await card())}`);
    const gave = await shares("cy", "viewer");
    if (gave != "200") return fail(`Bob's share with Cy answered ${gave}`);

    // The lists of documents: ada's row names both; Cy's, a viewer's, names its owner alone.
    const owners = await c.until(async () => {
      await c.gotoPage(list, `${c.origin}/documents`);
      const n = await named(list, d.id);
      return n?.join(" ") == "bob cy" ? n : null;
    });
    if (!owners) return fail(`ada's row of the document does not name Bob and Cy: ${JSON.stringify(await named(list, d.id))}`);
    const cy = (await c.signIn(hers, "cy", "/documents")).page;
    const told = await c.until(async () => {
      await c.gotoPage(cy, `${c.origin}/documents`);
      return await named(cy, d.id);
    });
    if (told?.length != 1 || told.includes("bob"))
      return fail(`Cy, a viewer, is told more than the owner on her row of the document, or has no row: ${JSON.stringify(told)}`);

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
      note: `Bob shared it with Cy: ada's row on her list named both, Cy's named ${told[0]} alone; with the owner's switch off Bob's card was the one line and his share got 403; on again, the form`,
    };
  } finally {
    await list.close().catch(() => {});
    await Promise.all([context, hers].map((x) => x.close().catch(() => {})));
  }
}

/** Who a document's row on someone's list names: the people on its Shared cell's card (null: no such row). */
const named = (page: Page, id: string) =>
  page.evaluate((id) => {
    const row = document.querySelector(`li[data-live="doc:${id}"]`);
    return row ? [...row.querySelectorAll(".sh .pop .f + .pn")].map((e) => e.textContent ?? "") : null;
  }, id);

/** What the editor's Share card shows: whether its form is there, and the line for who may not share. */
const shown = (page: Page) =>
  page.evaluate(() => {
    const sees = (id: string) => {
      const e = document.getElementById(id);
      return !!e && !e.hidden && e.getClientRects().length > 0;
    };
    return { form: sees("sharing-add"), line: sees("sharing-locked") ? document.getElementById("sharing-locked")!.innerText.trim() : "" };
  });
