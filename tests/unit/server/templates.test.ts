// A person's own templates (server/directory/lists.ts), the operation that marks one (template_document): "Make
// this a template" in Document settings, and every agent's tool; and their list (list_documents with templates), which
// New's dialog shows. Who sees which template is the oracle's (dev/oracles/api/templates-laws.ts).

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { Directory } from "../../../server/directory/index.ts";
import { OPERATIONS, runOperation } from "../../../server/operations/index.ts";
import { person, server } from "../../helpers/app";
import { memory } from "../../helpers/memory-sql";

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
  const own = async () =>
    ((await ada.tool("list_documents", { templates: true })).result.documents as Record<string, unknown>[]).map((d) => [
      d.id,
      d.title,
      d.description ?? null,
    ]);
  expect(await own()).toEqual([]);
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
