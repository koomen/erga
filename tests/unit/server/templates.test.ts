// A person's own templates (server/directory/lists.ts), and the operation that marks one (template_document): "Make
// this a template" in Document settings, and every agent's tool.

import { expect, test } from "bun:test";
import { Directory } from "../../../server/directory/index.ts";
import { OPERATIONS, runOperation } from "../../../server/operations/index.ts";
import { memory } from "../../helpers/memory-sql";

const doc = (id: string, title: string) => ({ id, owner: "Ada", title, created: 1, expires: null });
const op = OPERATIONS.find((o) => o.name == "template_document")!;

async function world() {
  const dir = new Directory(memory(), { admins: ["root"] });
  for (const login of ["ada", "bo", "cy"]) await dir.users.add({ login: "root", admin: true }, login);
  await dir.add(doc("aaaaaaaa", "Scorecard"));
  await dir.share({ login: "ada" }, "aaaaaaaa", "bo", "viewer");
  return dir;
}

test("a template's mark: a login is one in any case, and a deleted document's marks go with it", async () => {
  const dir = await world();
  await dir.lists.template("aaaaaaaa", "Bo", true);
  expect(await dir.lists.isTemplate("aaaaaaaa", "bo")).toBe(true);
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
  // Someone who can't open it is refused, and nothing is kept.
  await expect(as("cy", { document: "aaaaaaaa", make_template: true })).rejects.toThrow();
  expect(await dir.lists.isTemplate("aaaaaaaa", "cy")).toBe(false);
});
