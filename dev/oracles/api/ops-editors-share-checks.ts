// Who shares a document, through the server's API as the pages and the agents call it (share_document, ls), on the
// tests' server: wired into ops-docs-files-laws.ts. Someone who shares a document shows it to another person, so each
// person who may, and each who may not, is checked: the owner; an editor the document is shared with by name, while the
// owner lets editors (share_document editors_share); and nobody else, also not an editor by the share with everyone or
// by the share link (server/directory/model.ts, mayShare).

import * as Effect from "effect/Effect";
import { Directory } from "../../../server/directory/directory.ts";
import { OPERATIONS, runOperation, type Caller } from "../../../server/operations/index.ts";
import { VIA } from "../../../shared/attribution.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { ROOT, runTool, server, signIn } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`editors share: ${msg}`);
}
const same = (a: unknown, b: unknown, msg: string) => assert(JSON.stringify(a) == JSON.stringify(b), `${msg}: ${JSON.stringify(a)}`);
const op = (name: string) => OPERATIONS.find((o) => o.name == name)!;
const OWNER_ONLY = "Only the owner can share this document.";
const BY_NAME = "Only the owner, and an editor this document is shared with by name, can share it.";

export async function runEditorsShareChecks(): Promise<void> {
  const s = server();
  try {
    const [ada, bob, cy, dee, , fay, gil] = await Promise.all(["ada", "bob", "cy", "dee", "eve", "fay", "gil"].map((l) => signIn(s, l)));
    const doc = (await s.dir.add({ id: "docshr11", owner: "ada", title: "Plan", slug: "plan", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Plan</h1>" }, "index.html", { expires: null });
    const as = (who: { cookie: string }, name: string, args: Record<string, unknown>) => runTool(s, name, args, { cookie: who.cookie });
    const share = (who: { cookie: string }, args: Record<string, unknown>) => as(who, "share_document", { document: "/ada/plan", ...args });
    const access = async (who: { cookie: string }) => (await as(who, "ls", { document: "/ada/plan" })).result?.access;
    const withNow = async () => (await s.dir.permissions(doc.id)).map((p) => `${p.login}:${p.role}`);
    /** A share that is refused: its status and words, and nothing changed. */
    const refused = async (who: { cookie: string }, args: Record<string, unknown>, words: string, msg: string) => {
      const before = await withNow();
      const r = await share(who, args);
      assert(r.status == 403 && r.error == words, `${msg}: ${r.status} ${r.error}`);
      same(await withNow(), before, `${msg}, and nothing changed`);
    };

    // 1. Bob is an editor by name, Cy a commenter, and everyone who can sign in edits (Dee, by that alone).
    const shared = async (login: string, role: string) =>
      assert((await share(ada, { login, role })).status == 200, `the owner shares it with ${login}`);
    await shared("bob", "editor");
    await shared("cy", "commenter");
    assert((await as(cy, "ls", { document: "/ada/plan" })).result.access === undefined, "a commenter is told nothing of its sharing");
    await refused(cy, { login: "fay", role: "viewer" }, BY_NAME, "a commenter does not share it");
    // Someone with no role is not told the switch.
    await refused(fay, { login: "fay", role: "editor" }, OWNER_ONLY, "someone with no role does not share it");
    assert((await share(fay, { editors_share: false })).status == 403, "nor switches it");
    await shared("*", "editor");
    const first = await access(ada);
    assert(first.editorsShare === true, "a document's editors may share it, from its start");
    assert(
      (await access(bob)).permissions?.length == 4 && (await access(bob)).editorsShare === true,
      "ls tells an editor by name who it is shared with"
    );
    const dees = await access(dee);
    assert(
      dees && !("permissions" in dees) && !("link" in dees) && !("requests" in dees),
      "ls tells an editor by everyone's share no list"
    );
    assert(dees.editorsShare === true && dees.llmApi, "and tells them the switch and the Document LLM API");

    // 2. Bob shares it, and takes a share away; the list names him.
    const gave = await share(bob, { login: "eve", role: "viewer" });
    assert(gave.status == 200, `an editor by name shares it: ${gave.status} ${gave.error}`);
    const eves = gave.result.permissions.find((p: { login: string }) => p.login == "eve");
    assert(eves?.role == "viewer" && eves.grantedBy == "bob", "the share says who gave it");
    assert(gave.result.editorsShare === true, "the answer has the switch");

    // 3. Nobody else: not an editor by everyone's share.
    await refused(dee, { login: "fay", role: "viewer" }, BY_NAME, "an editor by the share with everyone does not share it");
    await refused(cy, { login: "fay", role: "viewer" }, BY_NAME, "a commenter by name, an editor by everyone's share, does not share it");
    await refused(dee, { login: "eve", role: "none" }, BY_NAME, "nor takes a share away");

    // 4. The share link: Bob makes it and reads it; Gil, an editor by the link, does not share.
    const made = await share(bob, { login: "/s", role: "editor" });
    const link = `${ROOT}/s/#${await s.dir.links.token(doc.id)}`;
    assert(made.status == 200 && made.result.link == link, "an editor by name makes the share link, and reads it");
    assert((await access(bob)).link == link, "ls answers the link to an editor by name");
    assert((await as(gil, "ls", { document: link })).status == 200, "Gil opens the link");
    assert((await as(gil, "ls", { document: "/ada/plan" })).result.canEdit === true, "and edits by it");
    await refused(gil, { login: "fay", role: "viewer" }, BY_NAME, "an editor by the share link does not share it");
    await refused(gil, { login: "gil", role: "editor" }, BY_NAME, "nor gives themself a share by name");
    await refused(gil, { login: "/s", reset_link: true }, BY_NAME, "nor resets the link");
    const reset = await share(bob, { login: "/s", reset_link: true });
    assert(reset.status == 200 && reset.result.link && reset.result.link != link, "an editor by name resets the link");
    assert((await as(gil, "ls", { document: "/ada/plan" })).result.canEdit === true, "(Gil edits by everyone's share still)");

    // 5. The owner's row and the switch are the owner's.
    const before = await withNow();
    const owners = await share(bob, { login: "ada", role: "viewer" });
    assert(owners.status != 200 && owners.error == "The owner's own permission can't be changed.", `the owner's row: ${owners.error}`);
    const switched = await share(bob, { editors_share: false });
    assert(switched.status == 403 && switched.error == "Only the owner can change this.", `an editor's switch: ${switched.error}`);
    const both = await share(bob, { login: "fay", role: "viewer", editors_share: false });
    assert(both.status == 403 && both.error == "Only the owner can change this.", "nor with a share in the same call");
    same(await withNow(), before, "which shares nothing");
    assert((await access(ada)).editorsShare === true, "the switch is as it was");
    assert((await share(dee, { editors_share: false })).status == 403, "an editor by everyone's share does not switch it");
    assert((await share(ada, { editors_share: "no" })).status == 400, "the switch is true or false");
    await Effect.runPromise(s.dir.setEditorsShare({ login: "bob" }, doc, false)).then(
      () => assert(false, "the directory let an editor switch it"),
      (e: Error) => assert(e.message == "Only the owner can change this.", `the directory's own refusal: ${e.message}`)
    );
    assert((await s.dir.get(doc.id))!.editorsShare === true, "the directory kept it");

    // 6. The owner turns it off: Bob shares no more, and is told no list; what he shared stays.
    const off = await share(ada, { editors_share: false });
    assert(off.status == 200 && off.result.editorsShare === false, "the owner turns it off");
    assert(
      off.result.permissions.some((p: { login: string }) => p.login == "eve"),
      "what an editor shared stays"
    );
    await refused(bob, { login: "fay", role: "viewer" }, OWNER_ONLY, "with the switch off an editor by name does not share it");
    await refused(bob, { login: "eve", role: "none" }, OWNER_ONLY, "nor takes a share away");
    await refused(bob, { login: "/s", reset_link: true }, OWNER_ONLY, "nor resets the link");
    await refused(bob, { login: "/s", role: "none" }, OWNER_ONLY, "nor turns the link off");
    const bobs = await access(bob);
    assert(
      bobs && !("permissions" in bobs) && !("link" in bobs) && bobs.editorsShare === false,
      "ls tells him the switch, and no list or link"
    );
    const llm = await share(bob, { llm_api_who: "signed_in" });
    assert(llm.status == 200 && llm.result.llmApi.who == "signed_in", "the Document LLM API is still an editor's");
    assert(
      !("permissions" in llm.result) && !("link" in llm.result) && llm.result.editorsShare === false,
      "and its answer has no list or link"
    );
    assert((await access(ada)).permissions.length == before.length, "the owner shares as before");

    // 7. On again, in one call with a share: Bob shares again. Through his agent too, which reads no link.
    const on = await share(ada, { login: "fay", role: "viewer", editors_share: true });
    assert(on.status == 200 && on.result.editorsShare === true, "the owner turns it on with a share");
    assert(
      on.result.permissions.some((p: { login: string }) => p.login == "fay"),
      "and the share is made"
    );
    assert((await share(bob, { login: "fay", role: "none" })).status == 200, "an editor by name shares again");
    const agent: Caller = { dir: s.dir, who: { login: "bob", via: VIA.agent }, origin: ROOT, platform: s.platform };
    const byAgent = (await runOperation(op("share_document"), { document: "/ada/plan", login: "fay", role: "commenter" }, agent)) as {
      permissions: { login: string }[];
      link?: string;
    };
    assert(byAgent.permissions.some((p) => p.login == "fay") && !("link" in byAgent), "his agent shares, and reads no link");
    // A token of his for another document reaches nothing here.
    const other = (await s.dir.add({ id: "docshr22", owner: "bob", title: "Other", slug: "other", created: 2000 })).doc;
    const elsewhere: Caller = { dir: s.dir, who: { login: "bob", onlyDoc: other.id }, origin: ROOT, platform: s.platform };
    await runOperation(op("share_document"), { document: doc.id, login: "gil", role: "viewer" }, elsewhere).then(
      () => assert(false, "a token of another document shared it"),
      (e: Error) => assert(e.message.includes("isn't it"), `another document's token: ${e.message}`)
    );
    assert(!(await s.dir.may({ login: "bob", onlyDoc: other.id }, "share", doc)), "and the directory says so");

    // 8. Bob is a commenter by name and an editor by everyone's share: he edits, and shares no more. Then he takes his
    // own share away, and has nothing of his own.
    assert((await share(ada, { login: "bob", role: "commenter" })).status == 200, "the owner makes Bob a commenter");
    assert((await as(bob, "ls", { document: "/ada/plan" })).result.canEdit === true, "he edits by everyone's share");
    await refused(bob, { login: "gil", role: "viewer" }, BY_NAME, "an editor by everyone's share, a commenter by name, does not share it");
    assert((await share(ada, { login: "bob", role: "editor" })).status == 200, "an editor again");
    assert((await share(bob, { login: "bob", role: "none" })).status == 200, "an editor takes their own share away");
    await refused(bob, { login: "bob", role: "editor" }, BY_NAME, "and shares no more");
  } finally {
    await disposeServer(s);
  }

  // 9. The switch tells the document's host, so that open pages read who it is shared with again.
  let told = 0;
  const dir = new Directory(memory(), { local: true, permissionsChanged: async () => void told++ });
  const { doc } = await dir.add({ id: "docshr33", owner: "ada", title: "One", created: 1 });
  assert(doc.editorsShare === true, "a new document's editors may share it");
  const was = told;
  await Effect.runPromise(dir.setEditorsShare({ login: "ada" }, doc, false));
  assert(told == was + 1 && (await dir.get(doc.id))!.editorsShare === false, "the owner's switch is kept, and the host is told");
  assert((await dir.openAs({ login: "ada" }, "d", doc.id))!.shares === true, "the owner shares with it off");
  await Effect.runPromise(dir.share({ login: "ada" }, doc.id, "bob", "editor"));
  assert((await dir.openAs({ login: "bob" }, "d", doc.id))!.shares === false, "the lookup says an editor does not, with it off");
  assert(!(await dir.may({ login: "bob" }, "share", doc)) && !(await dir.may(null, "share", doc)), "and the directory's own answer");
  await Effect.runPromise(dir.setEditorsShare({ login: "ada" }, doc, true));
  assert((await dir.openAs({ login: "bob" }, "d", doc.id))!.shares === true, "and that he does, with it on");
  // (`may` reads the switch from the database, not from the row it is given.)
  assert(await dir.may({ login: "bob" }, "share", doc), "the directory's answer reads the switch afresh");
}
