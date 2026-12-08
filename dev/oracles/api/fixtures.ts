// Shared in-memory server fixtures and observation helpers for dev/oracles/api/.

import { editKey } from "../../../server/documents/edit-key.ts";
import { pagesOrigin } from "../../../server/documents/index.ts";
import { MANIFEST, mint, ROOT, server, signIn } from "../../../tests/helpers/app.ts";
import { TOY_OPS, ToyApi } from "./toy.ts";

export const TRACKED_OPS = new Set(TOY_OPS.map((o) => o.name));
const SHARED_CSS = "body { margin: 0; }\n";
const SHARED_MANIFEST = {
  ...MANIFEST,
  shared: { "erga.css": { size: SHARED_CSS.length, type: "text/css; charset=utf-8", about: "Minimal look.", sha256: "0".repeat(64) } },
};

export type RealServer = ReturnType<typeof server>;

export async function disposeServer(s: RealServer): Promise<void> {
  for (const h of s.hosts.values()) await h.delete().catch(() => {});
  s.hosts.clear();
}

export async function setupBaseReal(opts: { hostA?: boolean; hostB?: boolean } = {}) {
  const s = server({ manifest: SHARED_MANIFEST, assets: { "/erga/erga.css": SHARED_CSS } });
  const [adaSignIn, bobSignIn] = await Promise.all([signIn(s, "ada"), signIn(s, "bob")]);
  await s.dir.users.signedIn("ada", "Ada", { create: true });
  await s.dir.users.signedIn("bob", "Bob", { create: true });
  await s.dir.users.setUserRole({ login: "tester", admin: true }, "ada", "admin");
  const docA = (await s.dir.add({ id: "docaaaa1", owner: "ada", title: "Alpha", slug: "alpha", created: 1000 })).doc;
  const docB = (await s.dir.add({ id: "docbbbb2", owner: "bob", title: "Beta", slug: "beta", created: 1000 })).doc;
  if (opts.hostA) await s.platform.docs.create(docA, { "index.html": "<h1>Alpha</h1><p>hello</p>" }, "index.html", { expires: null });
  if (opts.hostB) await s.platform.docs.create(docB, { "index.html": "<h1>Beta</h1><p>world</p>" }, "index.html", { expires: null });
  return { s, adaCookie: adaSignIn.cookie, bobCookie: bobSignIn.cookie, docA, docB };
}

export function setupBaseToy() {
  const toy = new ToyApi();
  toy.addUser("tester", true);
  toy.addUser("ada", true);
  toy.addUser("bob", false);
  toy.addDoc("docaaaa1", "ada", "alpha", false);
  toy.addDoc("docbbbb2", "bob", "beta", false);
  return toy;
}

export function projectToolList(
  tools: readonly { name: string; parameters?: { properties?: { op?: { enum?: string[] } } }; ops?: string[] }[]
) {
  return tools
    .map((t) => ({ name: t.name, ops: (t.ops ?? t.parameters?.properties?.op?.enum ?? [t.name]).filter((op) => TRACKED_OPS.has(op)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function classifyRoleError(err: string | undefined): string | undefined {
  if (!err || err.includes("shared parts")) return undefined;
  if (err.includes("and that isn't it")) return "onlyDoc";
  if (err.includes("can delete")) return "delete";
  if (err.includes("can share")) return "share";
  if (err.includes("comments on that document")) return "comment";
  if (err.includes("can't rename")) return "rename";
  if (err.includes("can't edit")) return "edit";
  if (err.includes("can't open")) return "open";
  return undefined;
}

let cachedAuthFixture: Promise<{
  s: RealServer;
  adaCookie: string;
  bobCookie: string;
  docA: { id: string; owner: string; slug: string };
  docB: { id: string; owner: string; slug: string };
  tokens: Record<string, { token: string; id: string }>;
}> | null = null;

export function getAuthFixture() {
  return (cachedAuthFixture ??= (async () => {
    const { s, adaCookie, bobCookie, docA, docB } = await setupBaseReal();
    const [tDoc, tDocs, tAdmin, tBobDocs] = await Promise.all([
      mint(s, adaCookie, { label: "ada-doc", scope: "document", doc: docA.id }),
      mint(s, adaCookie, { label: "ada-docs", scope: "documents" }),
      mint(s, adaCookie, { label: "ada-admin", scope: "admin" }),
      mint(s, bobCookie, { label: "bob-docs", scope: "documents" }),
    ]);
    return {
      s,
      adaCookie,
      bobCookie,
      docA,
      docB,
      tokens: {
        adaDocTok: { token: tDoc.token, id: tDoc.id },
        adaDocsTok: { token: tDocs.token, id: tDocs.id },
        adaAdminTok: { token: tAdmin.token, id: tAdmin.id },
        bobDocsTok: { token: tBobDocs.token, id: tBobDocs.id },
      },
    };
  })());
}

export async function resetAuthFixture(f: Awaited<ReturnType<typeof getAuthFixture>>) {
  const { s, tokens } = f;
  if (!(await s.dir.users.isAdmin("ada"))) await s.dir.users.setUserRole({ login: "tester", admin: true }, "ada", "admin");
  if (!(await s.dir.config.get("feedback"))) await s.dir.config.set({ login: "tester", admin: true }, "feedback", true);
  await s.sql.run("UPDATE agent_grants SET revoked = NULL");
  await s.sql.run("UPDATE agent_grants SET scope = 'document' WHERE id = ?1", tokens.adaDocTok!.id);
  await s.sql.run("UPDATE agent_grants SET scope = 'documents' WHERE id = ?1", tokens.adaDocsTok!.id);
  await s.sql.run("UPDATE agent_grants SET scope = 'admin' WHERE id = ?1", tokens.adaAdminTok!.id);
  await s.sql.run("UPDATE agent_grants SET scope = 'documents' WHERE id = ?1", tokens.bobDocsTok!.id);
  await s.sql.run(
    "DELETE FROM agent_grants WHERE id NOT IN (?1, ?2, ?3, ?4)",
    tokens.adaDocTok!.id,
    tokens.adaDocsTok!.id,
    tokens.adaAdminTok!.id,
    tokens.bobDocsTok!.id
  );
  await s.sql.run("DELETE FROM feedback");
  await s.dir.add({ id: "docaaaa1", owner: "ada", title: "Alpha", slug: "alpha", created: 1000 });
  await s.dir.add({ id: "docbbbb2", owner: "bob", title: "Beta", slug: "beta", created: 1000 });
}

let cachedDocOpsFixture: Promise<{
  s: RealServer;
  adaCookie: string;
  adaDocs: string;
  bobDocs: string;
  adaDocA: string;
  adaDocB: string;
}> | null = null;

export function getDocOpsFixture() {
  return (cachedDocOpsFixture ??= (async () => {
    const { s, adaCookie, bobCookie, docA, docB } = await setupBaseReal();
    await s.dir.share({ login: "bob" }, docB.id, "ada", "viewer");
    const [adaDocs, bobDocs, adaDocA, adaDocB] = await Promise.all([
      mint(s, adaCookie, { label: "a-docs", scope: "documents" }),
      mint(s, bobCookie, { label: "b-docs", scope: "documents" }),
      mint(s, adaCookie, { label: "a-docA", scope: "document", doc: docA.id }),
      mint(s, adaCookie, { label: "a-docB", scope: "document", doc: docB.id }),
    ]);
    return { s, adaCookie, adaDocs: adaDocs.token, bobDocs: bobDocs.token, adaDocA: adaDocA.token, adaDocB: adaDocB.token };
  })());
}

let cachedMcpFixture: Promise<{
  s: RealServer;
  adaCookie: string;
  docTok: string;
  docsTok: string;
  adminTok: string;
  revTok: string;
}> | null = null;

export function getMcpFixture() {
  return (cachedMcpFixture ??= (async () => {
    const { s, adaCookie, docA } = await setupBaseReal();
    const [tDoc, tDocs, tAdmin, tRev] = await Promise.all([
      mint(s, adaCookie, { label: "m-doc", scope: "document", doc: docA.id }),
      mint(s, adaCookie, { label: "m-docs", scope: "documents" }),
      mint(s, adaCookie, { label: "m-admin", scope: "admin" }),
      mint(s, adaCookie, { label: "m-rev", scope: "documents" }),
    ]);
    await s.platform.grants.revoke("ada", tRev.id);
    return { s, adaCookie, docTok: tDoc.token, docsTok: tDocs.token, adminTok: tAdmin.token, revTok: tRev.token };
  })());
}

let cachedRouteFixture: Promise<{
  s: RealServer;
  docId: string;
  pageOrig: string;
  adaKey: string;
  bobKey: string;
}> | null = null;

export function getRouteFixture() {
  return (cachedRouteFixture ??= (async () => {
    const { s, docA } = await setupBaseReal();
    await s.dir.config.set({ login: "tester", admin: true }, "parent_fetch_frames", false);
    await s.dir.share({ login: "ada", admin: true }, docA.id, "bob", "viewer");
    const pageOrig = pagesOrigin(docA.owner, docA.id, new URL(ROOT), s.platform);
    const adaKey = (await editKey(s.platform.secret, docA.owner, docA.id, { login: "ada", name: "Ada" })).key;
    const bobKey = (await editKey(s.platform.secret, docA.owner, docA.id, { login: "bob", name: "Bob" })).key;
    return { s, docId: docA.id, pageOrig, adaKey, bobKey };
  })());
}
