// /new and /scratch (server/documents/make.ts): each template's document, and another site's link or form, which asks
// first and makes nothing. The whole app, in memory.

import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { TEMPLATES } from "../../../server/pages/index.ts";
import { person, server, signedOut, type Server } from "../../helpers/app";

const template = (files: string) => readFileSync(new URL(`../../../${files}/index.html`, import.meta.url), "utf8");

/** Makes a document from a template (/new?template=<id>), as the dev login: the answer, and the document's address (no ?edit). */
async function newDoc(s: Server, id: string) {
  const r = await s.fetch(`/new?template=${id}`);
  const location = r.headers.get("location") ?? "";
  return { status: r.status, location, address: location.replace(/[?&]edit=?$/, "") };
}

/** A document's page and template metadata as stored, from its address. */
async function docOf(s: Server, address: string) {
  const { docName } = (await (await s.fetch(`${address}/api/doc`)).json()) as {
    docName: { id: string; starterTemplate?: string | null };
  };
  const html = await (await s.fetch(`/d/${docName.id}/doc/index.html`)).text();
  return { id: docName.id, starterTemplate: docName.starterTemplate ?? null, html };
}

test("/new?template=<id> makes each template's document, Document (id page) first; an unknown one (or the demo page) is a 404", async () => {
  const s = server();
  const page = await newDoc(s, "page");
  expect(page.status).toBe(302);
  expect(page.location).toMatch(/[?&]edit=?$/);
  expect(TEMPLATES[0].id).toBe("page");
  const pageDoc = await docOf(s, page.address);
  expect([pageDoc.html, pageDoc.starterTemplate]).toEqual([template("templates/doc"), "page"]);
  for (const t of TEMPLATES.slice(1)) {
    const made = await docOf(s, (await newDoc(s, t.id)).address);
    expect([made.html, made.starterTemplate], t.name).toEqual([template(`templates/${t.files}`), t.id]);
  }
  // Cloning via /new?from=<id> inherits the source document's starter template id.
  const slidesAddr = (await newDoc(s, "slides")).address;
  const slidesId = (await docOf(s, slidesAddr)).id;
  const clonedRes = await s.fetch(`/new?from=${slidesId}`);
  expect(clonedRes.status).toBe(302);
  const clonedAddr = (clonedRes.headers.get("location") ?? "").replace(/[?&]edit=?$/, "");
  expect((await docOf(s, clonedAddr)).starterTemplate).toBe("slides");
  expect((await newDoc(s, "nope")).status).toBe(404);
  expect((await newDoc(s, "demo")).status).toBe(404);
});

test("another site's link to /new asks first and makes nothing, and the gate refuses its form; the button, posted from here, makes the document", async () => {
  const p = await person(server());
  const before = await p.docs();
  const linked = await p.get("/new?from=landing", { headers: { "Sec-Fetch-Site": "cross-site" } });
  expect(linked.status).toBe(200);
  expect(await linked.text()).toContain(`<form method="post" action="/new?from=landing">`);
  expect(await p.docs()).toBe(before);
  // (A person's POST from another origin ends at the gate: gate/core.ts, Framing.)
  expect((await p.get("/new", { method: "POST", headers: { Origin: "https://elsewhere.example" } })).status).toBe(403);
  expect(await p.docs()).toBe(before);
  const posted = await p.get("/new", { method: "POST", headers: { Origin: p.origin } });
  expect(posted.status).toBe(302);
  expect(posted.headers.get("location") ?? "").toMatch(new RegExp(`^/${p.login}/`));
});

test("signed out, /scratch signs in first; another site's link asks first and makes nothing", async () => {
  const s = server();
  const out = await s.fetch("/scratch", { headers: signedOut() });
  expect(out.status).toBe(302);
  expect(out.headers.get("location")).toBe(`/auth/sign-in?next=${encodeURIComponent("/scratch")}`);
  const p = await person(s);
  const linked = await p.get("/scratch", { headers: { "Sec-Fetch-Site": "cross-site" } });
  expect(linked.status).toBe(200);
  expect(await linked.text()).toContain(`<form method="post" action="/scratch">`);
  // Nothing was made: no scratch document of theirs is in the directory.
  expect(await s.sql.all("SELECT id FROM documents WHERE owner = ?", p.login)).toEqual([]);
  // Same-origin /scratch creates a scratch doc with template "page".
  const madeScratch = await p.get("/scratch");
  expect(madeScratch.status).toBe(302);
  const scratchAddr = (madeScratch.headers.get("location") ?? "").replace(/[?&]edit=?$/, "");
  const scratchMeta = (await (await p.get(`${scratchAddr}/api/doc`)).json()) as { docName: { starterTemplate?: string | null } };
  expect(scratchMeta.docName.starterTemplate).toBe("page");
});
