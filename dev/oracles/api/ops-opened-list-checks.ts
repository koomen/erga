// A document shared with everyone on the server is on the list of whoever opened its page, signed in
// (server/documents/view.ts, address; server/directory/links.ts, seen), on the tests' server: wired into
// ops-docs-files-laws.ts. The list shows a document's title and address, so each opening that must not list it is
// checked beside the one that does: a page that did not open, a document shared with nobody, and the share taken
// away. An agent's opening and the server's own render keep nothing: api.opened holds those (opened-laws.ts). The
// directory's own law of the list is data.listed (dev/oracles/data/listed-laws.ts).
//
// Survivors: in address(), `d.owner != session.login.toLowerCase()` gone leaves every list as it is: the owner's row
// is the one of their own permission, whatever openings are recorded. The condition saves the database a statement
// at each of an owner's openings.

import { person, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`opened list: ${msg}`);
}
const same = (a: unknown, b: unknown, msg: string) => assert(JSON.stringify(a) == JSON.stringify(b), `${msg}: ${JSON.stringify(a)}`);

export async function runOpenedListChecks(): Promise<void> {
  const s = server();
  try {
    const [ada, bob] = [await person(s, "ada"), await person(s, "bob")];
    await person(s, "cy");
    const [open, closed] = [await ada.make(), await ada.make()];
    const at = async (id: string) => (await s.dir.get(id))!;
    /** Someone's list: each document's id, role and whether it is there with no permission of their own. */
    const list = async (who: string) => (await s.dir.lists.list(who)).map((d) => `${d.id}:${d.role}${d.held ? "+held" : ""}`);
    /** The status of a document's page for someone. */
    const page = async (who: typeof ada, id: string) => {
      const d = await at(id);
      return (await who.get(`/${d.owner}/${d.slug}`, { headers: { Accept: "text/html" } })).status;
    };
    assert(await s.dir.org(), "not everyone may sign in to the tests' server, so a share with everyone counts");

    // 1. Shared with nobody: Bob's page is refused, and his list stays empty.
    same(await page(bob, open), 403, "a document shared with nobody is refused");
    same(await list("bob"), [], "and is on nobody's list");

    // 2. Shared with everyone: on nobody's list until they open it. Bob opens its page: on his list, with the share's
    // role and no permission of his own.
    same((await ada.share(open, "*", "commenter")).status, 200, "ada shares it with everyone");
    same([await list("bob"), await list("cy")], [[], []], "shared with everyone, it is on no list yet");
    same(await page(bob, open), 200, "bob opens it");
    same(await list("bob"), [`${open}:commenter+held`], "it is on bob's list");
    same(await list("cy"), [], "and on nobody else's");
    const row = (await bob.docs()).split(/<li[ >]/).find((li) => li.includes(`data-live="doc:${open}"`)) ?? "(not listed)";
    assert(row != "(not listed)" && !row.includes('data-op="archive_document"'), `bob's page has the row, with no archive: ${row}`);

    // 3. The other document, shared with nobody, that Bob tries: still not on his list.
    same(await page(bob, closed), 403, "the other document is refused");
    same(await list("bob"), [`${open}:commenter+held`], "and not on his list");

    // 4. The share taken away: off Bob's list, and his page is refused. Made again: on his list only once he opens it.
    same((await ada.share(open, "*", "none")).status, 200, "ada takes the share away");
    same([await page(bob, open), await list("bob")], [403, []], "refused, and off his list");
    same((await ada.share(open, "*", "viewer")).status, 200, "ada shares it again");
    same(await list("bob"), [], "made again, it is not on his list");
    same([await page(bob, open), await list("bob")], [200, [`${open}:viewer+held`]], "he opens it: on his list again");

    // 5. Shared with Bob by name too: his row is his own, and he can archive it.
    same((await ada.share(open, "bob", "editor")).status, 200, "ada shares it with bob by name");
    same(await list("bob"), [`${open}:editor`], "his own row");
    assert((await bob.docs()).includes(`data-op="archive_document" data-id="${open}"`), "with its archive");
  } finally {
    await disposeServer(s);
  }
}
