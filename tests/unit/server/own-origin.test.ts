// A document's pages origin serves only the public parent-fetch loader, /erga-sw.js, and /erga-clear (zero APIs,
// zero edit keys, zero document bytes, zero cookies). All document APIs and editor runtime assets live on the app origin.

import { expect, test } from "bun:test";
import { person, ROOT, server } from "../../helpers/app.ts";

test("edit-key routes are removed and the pages origin serves zero APIs", async () => {
  const s = server();
  const p = await person(s);
  const id = await p.make();
  const address = (await p.tool<{ address: string }>("ls", { document: id })).result!.address;
  const viewer = await (await p.get(`${address}?edit`)).text();
  const own = new URL(/<meta name="erga-pages" content="([^"]+)">/.exec(viewer)![1]).origin;
  expect(own).not.toBe(ROOT);

  // Edit-key minting is removed on the app origin; /api/start remains app-origin session-only.
  expect((await p.get(`/d/${id}/api/key`, { method: "POST", headers: { Origin: ROOT } })).status).toBe(404);
  expect((await p.get(`/d/${id}/api/start`)).status).toBe(200);

  // Nothing of the document's APIs or tools answers on the pages origin (all non-navigation requests get 403, zero cookies).
  for (const r of [
    await s.fetch(`${own}/d/${id}/api/doc`),
    await s.fetch(`${own}/d/${id}/api/start`),
    await s.fetch(`${own}/api/tools/comments?doc=${id}`, {
      method: "POST",
      headers: { "content-type": "application/json", Origin: own },
      body: JSON.stringify({ document: id }),
    }),
    await s.fetch(`${own}/api/tools/list_documents`, {
      method: "POST",
      headers: { Origin: own },
      body: "{}",
    }),
  ]) {
    expect([r.status, r.headers.getSetCookie()]).toEqual([403, []]);
  }

  // The editor's public static library and hashed build answer cookie-free on both the app origin and pages origin.
  const library = await s.fetch(`${own}/erga/room.js`);
  expect([library.status, library.headers.getSetCookie()]).toEqual([200, []]);
  const build = /import "([^"]+)"/.exec(await library.text())![1];
  expect(build.startsWith("/_erga/")).toBe(true);
  const [ownAsset, rootAsset] = [await s.fetch(`${own}${build}`), await s.fetch(`${ROOT}${build}`)];
  expect([ownAsset.status, ownAsset.headers.getSetCookie()]).toEqual([rootAsset.status, []]);
});
