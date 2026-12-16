// Files for editors only (document/model/editors-only.ts), on the whole app in memory: each way out that a person who
// may not edit reaches (a viewer, a commenter, someone signed out, a published site) has no byte and no name of a file
// under editors-only/, and finds it as one that isn't there (404); an editor gets it on each.

import { expect, test } from "bun:test";
import { person, runTool, server, signedOut } from "../../helpers/app";

const SECRET = "SECRET-SPEAKER-NOTES";
const page = `<!doctype html><html><head><title>Deck</title></head><body><h1>Deck</h1></body></html>`;

async function world() {
  const s = server({ domains: ["site.test"] });
  const owner = await person(s, "tester");
  const made = await runTool<{ id: string }>(s, "create_document", {
    title: "Deck",
    files: {
      "index.html": page,
      "editors-only/notes.json": JSON.stringify({ notes: SECRET }),
      "editors-only/draft.html": `<!doctype html><h1>${SECRET}</h1>`,
    },
  });
  const id = made.result!.id;
  const [viewer, commenter, editor] = [await person(s), await person(s), await person(s)];
  await owner.share(id, viewer.login, "viewer");
  await owner.share(id, commenter.login, "commenter");
  await owner.share(id, editor.login, "editor");
  return { s, id, owner, viewer, commenter, editor };
}

/** Whether an answer names the folder or holds the secret. */
const leaks = (text: string) => text.includes(SECRET) || text.includes("editors-only");

test("a file for editors only: an editor reads it at every address; a viewer and a commenter find none", async () => {
  const { id, owner, viewer, commenter, editor } = await world();
  for (const at of [`/d/${id}/doc/editors-only/notes.json`, `/d/${id}/api/stored/editors-only/notes.json`]) {
    for (const p of [owner, editor]) {
      const r = await p.get(at);
      expect([at, r.status]).toEqual([at, 200]);
      expect(await r.text()).toContain(SECRET);
    }
    for (const p of [viewer, commenter]) {
      const r = await p.get(at);
      expect([at, r.status]).toEqual([at, 404]);
      expect(leaks(await r.text())).toBe(false);
    }
  }
  // Spelled another way, or by a page's address that would go to it: not found either.
  for (const at of [
    `/d/${id}/doc/editors-only%2Fnotes.json`,
    `/d/${id}/api/stored/editors-only%252Fnotes.json`,
    `/d/${id}/doc/./editors-only/notes.json`,
    `/d/${id}/doc/editors-only/draft`,
  ])
    expect([at, (await viewer.get(at)).status]).toEqual([at, 404]);
  expect((await owner.get(`/d/${id}/doc/editors-only/draft`)).status).toBe(302);
  // The page itself is everyone's.
  expect((await viewer.get(`/d/${id}/doc/index.html`)).status).toBe(200);
});

test("the folder's own address, with its index or not, and a file named editors-only: one not-found for a reader", async () => {
  const { s, id, owner, viewer } = await world();
  const answer = async (at: string) => {
    const r = await viewer.get(at);
    return [r.status, r.headers.get("content-type"), r.headers.get("cache-control"), await r.text()];
  };
  const none = await answer(`/d/${id}/doc/editors-only/notes.json`);
  expect(none[0]).toBe(404);
  const folder = async () => [await answer(`/d/${id}/doc/editors-only`), await answer(`/d/${id}/doc/editors-only/`)];
  expect(await folder()).toEqual([none, none]);
  expect((await owner.get(`/d/${id}/api/stored/editors-only/index.html`, { method: "PUT", body: `<h1>${SECRET}</h1>` })).ok).toBe(true);
  expect(await folder()).toEqual([none, none]);
  // A file at the top named so: as in the room and the tools, it is for editors only.
  const made = await runTool<{ id: string }>(s, "create_document", {
    title: "File",
    files: { "index.html": page, "editors-only": SECRET },
  });
  const file = made.result!.id;
  await owner.share(file, viewer.login, "viewer");
  expect(await answer(`/d/${file}/doc/editors-only`)).toEqual(none);
  expect(await (await owner.get(`/d/${file}/doc/editors-only`)).text()).toBe(SECRET);
});

test("the tools: ls, read and grep show a viewer no file for editors only; an editor's show it", async () => {
  const { id, viewer, editor } = await world();
  const ls = (p: typeof viewer) => p.tool("ls", { document: id });
  expect(JSON.stringify((await ls(viewer)).result)).not.toContain("editors-only");
  expect(JSON.stringify((await ls(editor)).result)).toContain("editors-only/notes.json");
  const read = await viewer.tool("read", { document: id, path: "editors-only/notes.json" });
  expect(read.ok).toBe(false);
  // (The answer names the path asked for, and no other file there.)
  expect(read.error).toMatch(/^editors-only\/notes\.json doesn't exist/);
  expect(leaks((read.error ?? "").replace("editors-only/notes.json doesn't exist", ""))).toBe(false);
  expect(JSON.stringify((await editor.tool("read", { document: id, path: "editors-only/notes.json" })).result)).toContain(SECRET);
  expect(leaks(JSON.stringify(await viewer.tool("grep", { document: id, pattern: "SECRET" })))).toBe(false);
  expect(JSON.stringify((await editor.tool("grep", { document: id, pattern: "SECRET" })).result)).toContain("editors-only/notes.json");
});

test("a copy, an export and a published site that a reader makes or sees hold no file for editors only", async () => {
  const { s, id, owner, viewer, editor } = await world();
  // A viewer copies the whole document into one of their own: the rest comes, not the editors' files.
  const mine = await viewer.make();
  const cp = await viewer.tool("edit", { op: "cp", document: id, from: ".", to: "copy/", to_document: mine });
  expect(cp.ok).toBe(true);
  expect(JSON.stringify((await viewer.tool("ls", { document: mine })).result)).not.toContain("editors-only");
  // A new document from it (/new?from=): the viewer's has none; the editor's has them.
  const fork = async (p: typeof viewer) => {
    const at = (await p.get(`/new?from=${id}`)).headers.get("location") ?? "";
    const name = (await (await p.get(`${at.replace(/[?&]edit=?$/, "")}/api/doc`)).json()) as { docName: { id: string } };
    return JSON.stringify((await p.tool("ls", { document: name.docName.id })).result);
  };
  expect(await fork(viewer)).not.toContain("editors-only");
  expect(await fork(editor)).toContain("editors-only/notes.json");
  // The ZIP: a reader's names no such file (a ZIP's names are plain bytes).
  const zip = async (p: typeof viewer) => new TextDecoder().decode(await (await p.get(`/d/${id}/export.zip`)).arrayBuffer());
  expect(leaks(await zip(viewer))).toBe(false);
  expect(await zip(owner)).toContain("editors-only/notes.json");
  // Its page can't be one for editors only: nobody else could open the document.
  const under = await runTool(s, "create_document", {
    title: "Notes",
    files: { "editors-only/a.html": page },
    index: "editors-only/a.html",
  });
  expect(under.error).toMatch(/can't be under editors-only/);
  // Published: the site has the page, and no file for editors only, whoever published.
  expect((await runTool(s, "set_publishing", { document: id, domain: "site.test" })).ok).toBe(true);
  expect((await runTool(s, "publish_document", { document: id })).ok).toBe(true);
  const site = (path: string) => s.fetch(`http://site.test${path}`, { headers: signedOut() });
  expect(await (await site("/")).text()).toContain("<h1>Deck</h1>");
  for (const path of ["/editors-only/notes.json", "/editors-only/draft.html", "/editors-only/draft"]) {
    const r = await site(path);
    expect([path, r.status]).toEqual([path, 404]);
  }
});
