// A person's own templates (server/directory/lists.ts), the operation that marks one (template_document): "Make
// this a template" in Document settings, and every agent's tool; and their list (list_documents with templates), which
// New's dialog shows. The server's standard templates: the documents an admin adds (template_document with standard),
// and the built-in ones an admin takes off (the setting templates_off). Who sees and copies which template is the
// oracle's (dev/oracles/api/templates-laws.ts).

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { Directory } from "../../../server/directory/index.ts";
import { type Caller, guideForToolCall, OPERATIONS, resolveDocumentGuide, runOperation } from "../../../server/operations/index.ts";
import { person, server } from "../../helpers/app";
import { memory } from "../../helpers/memory-sql";
import { templateLine } from "../../../shared/templates";

const doc = (id: string, title: string) => ({ id, owner: "Ada", title, created: 1, expires: null });
const op = OPERATIONS.find((o) => o.name == "template_document")!;

async function world() {
  const dir = new Directory(memory(), { admins: ["root"] });
  for (const login of ["ada", "bo"]) await Effect.runPromise(dir.users.add({ login: "root", admin: true }, login));
  await dir.add(doc("aaaaaaaa", "Scorecard"));
  await Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "bo", "viewer"));
  return dir;
}

test("a template's mark: a login is one in any case, and a deleted document's marks go with it", async () => {
  const dir = await world();
  await dir.lists.template("aaaaaaaa", "Bo", true);
  expect([await dir.lists.isTemplate("aaaaaaaa", "bo"), await dir.lists.isTemplate("aaaaaaaa", "BO")]).toEqual([true, true]);
  expect((await dir.lists.templates("BO")).map((d) => d.id)).toEqual(["aaaaaaaa"]);
  await dir.remove("aaaaaaaa");
  await dir.add(doc("aaaaaaaa", "Another"));
  expect(await dir.lists.isTemplate("aaaaaaaa", "bo")).toBe(false);
});

test("template_document: anyone who can open a document makes it their own template; nobody else's changes", async () => {
  const dir = await world();
  const as = (login: string, args: Record<string, unknown>) => runOperation(op, args, { dir, who: { login } });
  // A viewer may: the same people who may clone it. Again is the same.
  expect(await as("bo", { document: "aaaaaaaa", make_template: true })).toMatchObject({ is_template: true, document: { id: "aaaaaaaa" } });
  expect(await as("bo", { document: "aaaaaaaa", make_template: true })).toMatchObject({ is_template: true });
  // Without make_template it only says how it is: Bo's is, the owner's isn't.
  expect(await as("bo", { document: "aaaaaaaa" })).toMatchObject({ is_template: true });
  expect(await as("ada", { document: "aaaaaaaa" })).toMatchObject({ is_template: false });
  // Bo takes his off: the owner's own mark stays.
  await as("ada", { document: "aaaaaaaa", make_template: true });
  expect(await as("bo", { document: "aaaaaaaa", make_template: false })).toMatchObject({ is_template: false });
  expect([await dir.lists.isTemplate("aaaaaaaa", "bo"), await dir.lists.isTemplate("aaaaaaaa", "ada")]).toEqual([false, true]);
});

test("list_documents with templates: a person's own, in the order they made them, each with its page's description as it is now", async () => {
  const s = server();
  const ada = await person(s, "ada");
  const [notes, plan] = [await ada.make(), await ada.make()];
  await ada.tool("rename_document", { document: plan, title: "Project plan" });
  await ada.tool("set_head", { document: plan, description: "Proposal, mocks, risks." });
  const all = async () => (await ada.tool("list_documents", { templates: true })).result.documents as Record<string, unknown>[];
  const own = async () => (await all()).filter((d) => !d.builtIn).map((d) => [d.id, d.title, d.description ?? null]);
  expect(await own()).toEqual([]);
  // The built-in ones come first, as New's dialog has them, each with how many pages it has (edit's new makes a page of
  // one with one), but those an admin took off.
  const builtIn = async () => (await all()).filter((d) => d.builtIn).map((d) => [d.id, d.pages]);
  expect((await builtIn()).filter(([id]) => id == "design-board" || id == "project")).toEqual([
    ["design-board", 1],
    ["project", 2],
  ]);
  await Effect.runPromise(s.dir.config.set({ login: "tester", admin: true }, "templates_off", ["design-board"]));
  expect((await builtIn()).map(([id]) => id)).not.toContain("design-board");
  // The first made is first, whichever was edited last; one with no description has none.
  for (const document of [plan, notes]) await ada.tool("template_document", { document, make_template: true });
  expect(await own()).toEqual([
    [plan, "Project plan", "Proposal, mocks, risks."],
    [notes, "Untitled", null],
  ]);
  // The description is the page's, read when asked: a template is live.
  await ada.tool("set_head", { document: plan, description: "Proposal and risks." });
  expect((await own())[0]).toEqual([plan, "Project plan", "Proposal and risks."]);
  // The list itself says no description, and a template is on it as any document.
  const listed = (await ada.tool("list_documents")).result.documents as Record<string, unknown>[];
  expect(listed.map((d) => [d.id, "description" in d]).sort()).toEqual(
    [
      [notes, false],
      [plan, false],
    ].sort()
  );
});

test("template_document with standard: an admin who may share the document adds it; an admin or its owner takes it off; the agent asks first", async () => {
  const dir = await world();
  const as = (login: string, args: Record<string, unknown>) =>
    runOperation(op, { document: "aaaaaaaa", ...args }, { dir, who: { login, ...(login == "root" ? { admin: true } : {}) } });
  const state = async (login: string) => {
    const r = (await as(login, {})) as { standard: boolean; may_standard: boolean };
    return [r.standard, r.may_standard];
  };
  // An admin who may only view it may not share it: no. Nor the owner, who is no admin.
  await Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "root", "viewer"));
  expect(await state("root")).toEqual([false, false]);
  await expect(as("root", { standard: true })).rejects.toThrow("Only an admin who may share this document");
  await expect(as("ada", { standard: true })).rejects.toThrow("Only an admin who may share this document");
  // An editor by name may share it, while the owner lets editors: the admin adds it.
  await Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "root", "editor"));
  expect(await state("root")).toEqual([false, true]);
  expect(await as("root", { standard: true })).toMatchObject({ standard: true, is_template: false });
  // It stays when the admin can no longer open it. Someone else may not take it off; its owner may, and so may the admin, by its id.
  await Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "root", null));
  expect([await state("bo"), await state("ada")]).toEqual([
    [true, false],
    [true, true],
  ]);
  await expect(as("bo", { standard: false })).rejects.toThrow("Only an admin or its owner");
  // A mark of the admin's own in the same call needs the document open, as any mark: nothing changes.
  await expect(as("root", { standard: false, make_template: true })).rejects.toThrow("You can't open that document");
  expect([await dir.lists.isStandard("aaaaaaaa"), await dir.lists.isTemplate("aaaaaaaa", "root")]).toEqual([true, false]);
  expect(await as("root", { standard: false })).toMatchObject({ standard: false });
  await Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "root", "editor"));
  await as("root", { standard: true });
  expect(await as("ada", { standard: false })).toMatchObject({ standard: false, may_standard: false });
  // The person's own agent asks before either, in words that say who gets the document.
  expect(op.asks!({ document: "/ada/scorecard", standard: true })).toBe(
    "Add /ada/scorecard to the standard templates: everyone on this server will be able to copy it, now and after later edits"
  );
  expect(op.asks!({ document: "/ada/scorecard", standard: false })).toBe("Take /ada/scorecard off the standard templates");
  expect(op.asks!({ document: "/ada/scorecard", make_template: true })).toBeNull();
});

test("the standard templates in list_documents with templates: first, each with its description and owner, also for someone who may not open it; one that is their own too shows once", async () => {
  const s = server();
  const ada = await person(s, "ada"),
    bo = await person(s, "bo");
  const [plan, notes] = [await ada.make(), await ada.make()];
  await ada.tool("set_head", { document: plan, description: "Proposal, mocks, risks." });
  for (const document of [notes, plan]) await ada.tool("template_document", { document, make_template: true });
  await s.dir.lists.setStandard(plan, true);
  const listed = async (p: typeof ada) =>
    ((await p.tool("list_documents", { templates: true })).result.documents as Record<string, unknown>[])
      .filter((d) => !d.builtIn)
      .map((d) => [d.id, d.standard ?? false, d.owner, d.description ?? null]);
  expect(await listed(ada)).toEqual([
    [plan, true, "ada", "Proposal, mocks, risks."],
    [notes, false, "ada", null],
  ]);
  expect(await listed(bo)).toEqual([[plan, true, "ada", "Proposal, mocks, risks."]]);
});

test("the setting templates_off: the built-in templates an admin took off the standard list; never Document", async () => {
  const dir = await world();
  const root = { login: "root", admin: true };
  expect(await dir.config.get("templates_off")).toEqual([]);
  await Effect.runPromise(dir.config.set(root, "templates_off", ["slides", "typst", "slides"]));
  expect(await dir.config.get("templates_off")).toEqual(["slides", "typst"]);
  await expect(Effect.runPromise(dir.config.set(root, "templates_off", ["page"]))).rejects.toThrow("Document always stays");
  await expect(Effect.runPromise(dir.config.set(root, "templates_off", "slides"))).rejects.toThrow("must be a list of template ids");
});

test("a standard document's line: its description, as a sentence, then whose it is", () => {
  expect(templateLine("Wins and asks", "maya", "ada")).toBe("Wins and asks. By maya.");
  expect(templateLine("Is it done?", "Ada", "ada")).toBe("Is it done? By you.");
  expect(templateLine(undefined, "maya", "ada")).toBe("By maya.");
});

test("Admin › Documents, Standard templates: a document on the list shows its description also to an admin who can't open it; Add offers only the documents the admin may share that are not on it", async () => {
  const s = server();
  const admin = await person(s, "tester"),
    ada = await person(s, "ada");
  const [own, shared, viewed, added] = [await admin.make(), await ada.make(), await ada.make(), await ada.make()];
  for (const [document, title] of [
    [own, "Mine"],
    [shared, "Shared & co"],
    [viewed, "Viewed"],
    [added, "Weekly update"],
  ])
    await (document == own ? admin : ada).tool("rename_document", { document, title });
  await ada.tool("set_head", { document: added, description: "Wins and asks" });
  await ada.share(shared, "tester", "editor");
  await ada.share(viewed, "tester", "viewer");
  await ada.share(added, "tester", "editor");
  const kept = await admin.make();
  for (const document of [added, kept]) await admin.tool("template_document", { document, standard: true });
  // (The admin sees the list whole: also a document on it that they can no longer open.)
  await ada.share(added, "tester", "none");
  const row = /<li class="templates"[^]*?<\/li>/.exec(await (await admin.get("/admin/documents")).text())![0];
  const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
  const rows = [...row.matchAll(/<tr data-(template|doc)="([^"]+)">([^]*?)<\/tr>/g)].map((m) => [m[2], text(m[3])]);
  expect(rows.slice(-2)).toEqual([
    [added, "|Weekly update|Wins and asks. By ada.|Remove|"],
    [kept, "|Untitled|By you.|Remove|"],
  ]);
  // What Add offers: the admin's own document, and one they may share, by its title as text. Not one they may only
  // view, and not one that is on the list.
  const choices = [...row.matchAll(/<button type="button" data-(template|doc)="([^"]+)"[^>]*>([^]*?)<\/button>/g)].map((m) => [
    m[2],
    text(m[3]),
  ]);
  expect(choices.sort()).toEqual(
    [
      [own, "|Mine|yours|"],
      [shared, "|Shared &amp; co|ada’s; you may share it|"],
    ].sort()
  );
});

test("a page added from a template has its own template's guide; the document's page keeps the document's", async () => {
  const s = server();
  const ada = await person(s, "ada");
  const id = await ada.make();
  expect((await ada.tool("new", { document: id, path: "board", template: "design-board" })).result.made).toEqual(["board.html", "api.js"]);
  expect((await ada.tool("new", { document: id, path: "plain", template: "blank" })).result.made).toBeUndefined();
  const doc = (await s.dir.get(id))!;
  expect((await resolveDocumentGuide(s.platform, doc, "board.html")).template).toBe("design-board");
  expect((await resolveDocumentGuide(s.platform, doc)).template).toBe("page");
  // An agent's new of that page brings that guide with its answer, the first time.
  const caller = { who: { login: "ada" }, dir: s.dir, platform: s.platform } as unknown as Caller;
  const args = { document: id, path: "board.html" };
  const guide = await guideForToolCall({ op: "new", args, result: {}, caller, seenFor: () => new Set() });
  expect(guide?.text).toContain("# Template: Design Board");
});
