// Folders on the Documents list (server/directory/folders.ts), on an in-memory database: a folder of one's own
// gives nobody access; a shared one gives its people its role on each document in it, beside the document's own
// shares, which are as they were when the folder's part goes.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import type { Directory, Folder, NotAllowed, NotFound } from "../../../server/directory/index.ts";
import { FOLDER_OPERATIONS } from "../../../server/operations/folders.ts";
import { person, server } from "../../helpers/app.ts";
import { ADMIN, fresh, google } from "../../helpers/sign-in.ts";

const ada = { login: "ada" },
  bo = { login: "bo" },
  cy = { login: "cy" };
const run = <A>(e: Effect.Effect<A, NotAllowed | NotFound>) => Effect.runPromise(e);
const refusal = (e: Effect.Effect<unknown, NotAllowed | NotFound>) =>
  Effect.runPromise(Effect.flip(e)).then((r) => ({ message: r.message, offer: "offer" in r ? (r.offer ?? null) : null }));

/** A server where anyone signs in, with ada's documents a… and b…, and bo's c…. */
async function start() {
  const dir = fresh({ defaults: { public_sharing: true }, credentialSecret: "a-secret" });
  await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
  for (const [id, owner, title] of [
    ["aaaaaaaa", "ada", "Plan"],
    ["bbbbbbbb", "ada", "Notes"],
    ["cccccccc", "bo", "Budget"],
  ])
    await dir.add({ id: id!, owner: owner!, title: title!, created: 1, expires: null });
  return dir;
}
const doc = async (dir: Directory, id: string) => (await dir.get(id))!;
const roles = async (dir: Directory, id: string) => Object.fromEntries((await dir.permissions(id)).map((p) => [p.login, p.role]));
/** A person's list: each document's title, with its folder's name. */
const listed = async (dir: Directory, login: string) => {
  const names = new Map((await dir.folders.list(login)).map((f) => [f.id, f.name]));
  return Object.fromEntries((await dir.lists.list(login)).map((d) => [d.title, d.folder ? names.get(d.folder) : null]));
};
const again = async (dir: Directory, who: { login: string }, f: Folder) => (await dir.folders.find(who.login, f.id))!;

test("a folder of one's own is a place on one's list: it gives nobody access, and holds what its owner can open", async () => {
  const dir = await start();
  const work = await run(dir.folders.make(ada, "  Work  stuff "));
  expect(work).toMatchObject({ owner: "ada", name: "Work stuff", role: "owner", people: [] });
  // One name for one folder of a person's, whatever its capitals; another person's is their own.
  expect(await refusal(dir.folders.make(ada, "work STUFF"))).toEqual({
    message: "You already have a folder named “Work stuff”.",
    offer: null,
  });
  expect(await refusal(dir.folders.make(ada, "   "))).toEqual({ message: "Give the folder a name.", offer: null });
  const bos = await run(dir.folders.make(bo, "Work stuff"));
  expect((await run(dir.folders.rename(ada, work, "work stuff "))).name).toBe("work stuff");
  expect((await run(dir.folders.rename(ada, work, "Work"))).name).toBe("Work");

  // A document shared with ada goes in her folder as her own do, and nobody's access changes.
  await run(dir.share(bo, "cccccccc", "ada", "viewer"));
  const before = [await roles(dir, "aaaaaaaa"), await roles(dir, "cccccccc")];
  expect(await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), work))).toMatchObject({
    from: null,
    to: { id: work.id },
    settled: [],
  });
  await run(dir.folders.move(ada, await doc(dir, "cccccccc"), work));
  expect([await roles(dir, "aaaaaaaa"), await roles(dir, "cccccccc")]).toEqual(before);
  expect(await listed(dir, "ada")).toEqual({ Plan: "Work", Notes: null, Budget: "Work" });
  // Bo's list has his document where he keeps it, and never ada's folder.
  expect(await listed(dir, "bo")).toEqual({ Budget: null });
  expect((await dir.folders.list("bo")).map((f) => f.id)).toEqual([bos.id]);
  expect(await dir.folders.find("bo", work.id)).toBeNull();
  // One folder at a time: into another, it leaves the first.
  const other = await run(dir.folders.make(ada, "Other"));
  expect((await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), other))).from?.name).toBe("Work");
  expect(await listed(dir, "ada")).toEqual({ Plan: "Other", Notes: null, Budget: "Work" });

  // A share that stops takes the document out of that person's folder; a deleted folder leaves its documents.
  await run(dir.share(bo, "cccccccc", "ada", null));
  await run(dir.share(bo, "cccccccc", "ada", "viewer"));
  expect(await listed(dir, "ada")).toEqual({ Plan: "Other", Notes: null, Budget: null });
  expect(await refusal(dir.folders.remove(bo, { ...other, role: "viewer" }))).toEqual({
    message: "Only ada can delete the folder “Other”.",
    offer: null,
  });
  await run(dir.folders.remove(ada, other));
  expect(await listed(dir, "ada")).toEqual({ Plan: null, Notes: null, Budget: null });
  expect((await dir.folders.list("ada")).map((f) => f.name)).toEqual(["Work"]);
  // A deleted document leaves no place behind.
  await run(dir.folders.move(ada, await doc(dir, "bbbbbbbb"), work));
  await dir.remove("bbbbbbbb");
  expect(await listed(dir, "ada")).toEqual({ Plan: null, Budget: null });
  // Nor an archived one, in a folder that nobody else sees: shared later, the folder must not give it. It is filed
  // again once it is back.
  await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), work));
  await run(dir.lists.archive("aaaaaaaa", "ada", true));
  expect((await refusal(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), work))).message).toBe(
    "“Plan” is in your archive: restore it, then put it in a folder."
  );
  await dir.add({ id: "ssssssss", owner: "ada", title: "Jot", created: 1, expires: 9, scratch: true });
  expect((await refusal(dir.folders.move(ada, await doc(dir, "ssssssss"), work))).message).toBe(
    "“Jot” is a scratch document: save it, then put it in a folder."
  );
  await dir.add({ id: "hhhhhhhh", owner: "-home", title: "Home", created: 1, expires: null });
  expect((await refusal(dir.folders.move(ada, await doc(dir, "hhhhhhhh"), work))).message).toBe("The homepage goes in no folder.");
  await run(dir.folders.share(ada, work, "cy", "viewer"));
  await run(dir.lists.archive("aaaaaaaa", "ada", false));
  expect([await listed(dir, "ada"), await roles(dir, "aaaaaaaa")]).toEqual([{ Plan: null, Budget: null }, { ada: "owner" }]);
  // Two moves at once that name one new folder make one folder.
  const [one, two] = await Promise.all(["aaaaaaaa", "cccccccc"].map(async (id) => run(dir.folders.move(ada, await doc(dir, id), "Later"))));
  expect([one!.to!.id, await listed(dir, "ada")]).toEqual([two!.to!.id, { Plan: "Later", Budget: "Later" }]);
  // (Nor is a move that names a folder made a moment before refused: the name is that folder.)
  expect((await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), " LATER"))).to?.id).toBe(one!.to!.id);
});

test("a shared folder gives its role on each document in it, beside the document's own shares", async () => {
  const dir = await start();
  let team = await run(dir.folders.make(ada, "Team"));
  await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), team));
  // Cy has the plan by its own share, as a commenter.
  await run(dir.share(ada, "aaaaaaaa", "cy", "commenter"));
  ({ folder: team } = await run(dir.folders.share(ada, team, "bo", "editor")));
  await run(dir.folders.share(ada, team, "cy", "viewer"));
  team = await again(dir, ada, team);
  expect(team.people).toEqual([
    { login: "bo", role: "editor" },
    { login: "cy", role: "viewer" },
  ]);
  // The higher of the two while it is in the folder.
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "editor", cy: "commenter" });
  expect(await dir.access(bo, await doc(dir, "aaaaaaaa"))).toBe("editor");
  expect(await listed(dir, "bo")).toEqual({ Budget: null, Plan: "Team" });
  expect((await dir.lists.list("bo")).find((d) => d.title == "Plan")).toMatchObject({ via: true, own: null, role: "editor" });
  await run(dir.folders.share(ada, team, "cy", "editor"));
  expect((await dir.lists.list("cy")).find((d) => d.title == "Plan")).toMatchObject({ via: false, own: "commenter", role: "editor" });
  await run(dir.folders.share(ada, team, "cy", "viewer"));
  expect(await dir.folders.part(await doc(dir, "aaaaaaaa"))).toEqual({
    id: team.id,
    name: "Team",
    owner: "ada",
    people: team.people,
    own: { bo: null, cy: "commenter" },
  });

  // A document that comes in gets the folder's people (bo, who asked ada for it, has his answer); one that goes out
  // loses only what the folder gave.
  await run(dir.requests.ask("bbbbbbbb", "bo"));
  await run(dir.folders.move(ada, await doc(dir, "bbbbbbbb"), team));
  expect(await dir.requests.waiting("ada")).toEqual([]);
  expect(await roles(dir, "bbbbbbbb")).toEqual({ ada: "owner", bo: "editor", cy: "viewer" });
  await run(dir.folders.move(ada, await doc(dir, "bbbbbbbb"), null));
  expect(await roles(dir, "bbbbbbbb")).toEqual({ ada: "owner" });
  expect(await dir.access(bo, await doc(dir, "bbbbbbbb"))).toBe(null);

  // A share made by hand while it is in the folder is the document's own: it stays when the folder's part goes.
  await run(dir.share(ada, "aaaaaaaa", "bo", "viewer"));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "editor", cy: "commenter" });
  // A folder's role that changes, changes each document's; a document's own share that stops leaves the folder's.
  await run(dir.folders.share(ada, team, "cy", "editor"));
  expect((await roles(dir, "aaaaaaaa")).cy).toBe("editor");
  // (Cy's archive of it too: it does not come back to their list.)
  await run(dir.lists.archive("aaaaaaaa", "cy", true));
  await run(dir.share(ada, "aaaaaaaa", "cy", null));
  expect([(await roles(dir, "aaaaaaaa")).cy, await listed(dir, "cy")]).toEqual(["editor", {}]);
  await run(dir.lists.archive("aaaaaaaa", "cy", false));
  await run(dir.share(ada, "aaaaaaaa", "cy", "commenter"));
  // No longer shared with cy: back to the document's own share. Deleted: bo's too.
  await run(dir.folders.share(ada, team, "cy", null));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "editor", cy: "commenter" });
  await run(dir.folders.remove(ada, await again(dir, ada, team)));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "viewer", cy: "commenter" });
  expect(await listed(dir, "bo")).toEqual({ Budget: null, Plan: null });
  expect(await dir.folders.part(await doc(dir, "aaaaaaaa"))).toBeNull();
});

test("who puts a document in a shared folder and takes it out", async () => {
  const dir = await start();
  let team = await run(dir.folders.make(ada, "Team"));
  // Bo's budget is ada's by its link alone, in her folder, and the link ends: the folder is shared with no word of a
  // document that she can open no more.
  await run(dir.share(bo, "cccccccc", "/s", "viewer"));
  await dir.openLink(ada, (await dir.links.token("cccccccc"))!);
  await run(dir.folders.move(ada, await doc(dir, "cccccccc"), team));
  await run(dir.share(bo, "cccccccc", "/s", null));
  await run(dir.folders.share(ada, team, "cy", "viewer"));
  ({ folder: team } = await run(dir.folders.share(ada, await again(dir, ada, team), "cy", null)));
  expect(await roles(dir, "cccccccc")).toEqual({ bo: "owner" });
  // Bo's budget is ada's to view, not to share: in her own folder, yes; in one she shares, no.
  await run(dir.share(bo, "cccccccc", "ada", "viewer"));
  await run(dir.folders.move(ada, await doc(dir, "cccccccc"), team));
  const no = await refusal(dir.folders.share(ada, team, "cy", "viewer"));
  expect(no).toEqual({ message: "“Budget” is not yours to share: take it out of “Team” to share it.", offer: "Take it out of the folder" });
  expect((await again(dir, ada, team)).people).toEqual([]);
  ({ folder: team } = await run(dir.folders.share(ada, team, "cy", "viewer", { takeOut: true })));
  expect(await listed(dir, "ada")).toMatchObject({ Budget: null });
  expect((await refusal(dir.folders.move(ada, await doc(dir, "cccccccc"), team))).message).toContain(
    "So you can't put “Budget” in a shared folder."
  );
  expect(await roles(dir, "cccccccc")).toEqual({ ada: "viewer", bo: "owner" });

  // A viewer of the folder puts nothing in it; an editor does, with a document of their own, and ada can then edit it.
  const cys = await again(dir, cy, team);
  await dir.add({ id: "dddddddd", owner: "cy", title: "Ideas", created: 1, expires: null });
  expect((await refusal(dir.folders.move(cy, await doc(dir, "dddddddd"), cys))).message).toBe(
    "You can view the folder “Team”. Only its owner and its editors put documents in it."
  );
  await run(dir.folders.share(ada, team, "bo", "editor"));
  await run(dir.folders.move(bo, await doc(dir, "cccccccc"), await again(dir, bo, team)));
  expect(await roles(dir, "cccccccc")).toEqual({ ada: "editor", bo: "owner", cy: "viewer" });
  expect(await listed(dir, "ada")).toMatchObject({ Budget: "Team" });
  // One shared folder at most.
  const second = await run(dir.folders.make(bo, "Second"));
  const { folder: shared2 } = await run(dir.folders.share(bo, second, "cy", "viewer"));
  await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), team));
  await run(dir.share(ada, "aaaaaaaa", "dan", "editor"));
  const dan = { login: "dan" };
  const own = await run(dir.folders.make(dan, "Own"));
  await run(dir.folders.move(dan, await doc(dir, "aaaaaaaa"), own));
  expect((await refusal(dir.folders.share(dan, own, "cy", "viewer"))).message).toBe(
    "“Plan” is in another shared folder: take it out of “Own” to share it."
  );
  const { folder: dans } = await run(dir.folders.share(dan, await run(dir.folders.make(dan, "Dan's")), "cy", "viewer"));
  expect((await refusal(dir.folders.move(dan, await doc(dir, "aaaaaaaa"), dans))).message).toBe(
    "“Plan” is in another shared folder: a document is in one shared folder at most."
  );
  await run(dir.share(ada, "aaaaaaaa", "dan", null));
  expect((await refusal(dir.folders.share(ada, { ...shared2, role: "viewer" }, "ada", "viewer"))).message).toBe(
    "Only bo can change who the folder “Second” is shared with."
  );
  // Out: the folder's owner, and whoever may share the document (an editor of the folder is the document's by name); not its viewer.
  expect((await refusal(dir.folders.move(cy, await doc(dir, "cccccccc"), null))).message).toBe(
    "Only the owner of the shared folder “Team”, and someone who can share “Budget”, can take it out."
  );
  expect((await run(dir.folders.move(bo, await doc(dir, "aaaaaaaa"), null))).settled).toEqual([
    { id: "aaaaaaaa", logins: ["bo", "cy"], lost: ["bo", "cy"] },
  ]);
  await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), team));
  await run(dir.folders.move(ada, await doc(dir, "cccccccc"), null));
  // Ada's own share of it (viewer) is as it was.
  expect(await roles(dir, "cccccccc")).toEqual({ ada: "viewer", bo: "owner" });

  // Someone who leaves, or with whom it is shared no more, takes their documents out and loses what it gave.
  await run(dir.folders.move(bo, await doc(dir, "cccccccc"), await again(dir, bo, team)));
  expect(await refusal(dir.folders.leave(ada, team))).toEqual({
    message: "“Team” is your own folder: delete it, or stop sharing it.",
    offer: null,
  });
  await run(dir.folders.leave(bo, await again(dir, bo, team)));
  expect(await roles(dir, "cccccccc")).toEqual({ ada: "viewer", bo: "owner" });
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", cy: "viewer" });
  expect(await listed(dir, "bo")).toEqual({ Budget: null });
  expect((await dir.folders.list("bo")).map((f) => f.name)).toEqual(["Second"]);
});

test("a folder shared with an address waits for the account that signs in with it", async () => {
  const dir = await start();
  const team = await run(dir.folders.make(ada, "Team"));
  await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), team));
  await run(dir.folders.share(ada, team, "Gil@Example.org", "commenter"));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", "gil@example.org": "commenter" });
  expect((await refusal(dir.folders.share(ada, team, "*", "viewer"))).message).toBe(
    "A folder is shared with people by name: a username or an email address."
  );
  const gil = google("g-gil", "gil@example.org");
  await Effect.runPromise(dir.identities.createAccount("gil", gil));
  await dir.claimShares("gil", gil);
  expect((await again(dir, ada, team)).people).toEqual([{ login: "gil", role: "commenter" }]);
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", gil: "commenter" });
  expect(await listed(dir, "gil")).toEqual({ Plan: "Team" });
  expect(await dir.access({ login: "gil" }, await doc(dir, "aaaaaaaa"))).toBe("commenter");
  // A share of the document itself that waits under another address of his is his too, beside what the folder gives.
  await run(dir.share(ada, "aaaaaaaa", "gil3@example.org", "editor"));
  await dir.claimShares("gil", google("g-gil3", "gil3@example.org"));
  expect([await roles(dir, "aaaaaaaa"), (await dir.folders.part(await doc(dir, "aaaaaaaa")))!.own]).toEqual([
    { ada: "owner", gil: "editor" },
    { gil: "editor" },
  ]);
  // A folder of gil's own that waited under another address of his is his already: he is no member of it.
  const mine = await run(dir.folders.make({ login: "gil" }, "Mine"));
  await run(dir.folders.share({ login: "gil" }, mine, "gil2@example.org", "viewer"));
  await dir.claimShares("gil", google("g-gil2", "gil2@example.org"));
  expect(await again(dir, { login: "gil" }, mine)).toMatchObject({ role: "owner", people: [] });
  // A name that only a folder has is in use: no new account takes it, with what the folder would give.
  await run(dir.folders.share({ login: "gil" }, mine, "hal", "viewer"));
  await run(dir.folders.make({ login: "zed" }, "Zed's"));
  expect(await Promise.all(["hal", "zed", "yan"].map((n) => dir.identities.inUse(n)))).toEqual([true, true, false]);
});

test("a document's own icon is its page's, as its host reports it with each edit; a copy starts with it", async () => {
  const dir = await start();
  expect((await dir.get("aaaaaaaa"))!.icon).toBeNull();
  await dir.edited("aaaaaaaa", { modified: 5, pageTitle: "Plan", pageIcon: "pin.svg" });
  expect((await dir.lists.list("ada")).find((d) => d.id == "aaaaaaaa")?.icon).toBe("pin.svg");
  // (An edit that says nothing of the icon leaves it; one that says the page has none takes it away.)
  await dir.edited("aaaaaaaa", { modified: 6, pageTitle: "Plan" });
  expect((await dir.get("aaaaaaaa"))!.icon).toBe("pin.svg");
  await dir.edited("aaaaaaaa", { modified: 7, pageTitle: "Plan", pageIcon: null });
  expect((await dir.get("aaaaaaaa"))!.icon).toBeNull();
  await dir.add({ id: "eeeeeeee", owner: "ada", title: "Copy", created: 1, expires: null, icon: "pin.svg" });
  expect((await dir.get("eeeeeeee"))!.icon).toBe("pin.svg");
});

test("a document in someone else's shared folder stays its owner's to take back", async () => {
  const dir = await start();
  const dan = { login: "dan" };
  // Bo edits ada's plan, and files it in dan's folder, which dan shares with him and with cy.
  await run(dir.share(ada, "aaaaaaaa", "bo", "editor"));
  let dans = await run(dir.folders.make(dan, "Dan's"));
  ({ folder: dans } = await run(dir.folders.share(dan, dans, "bo", "editor")));
  ({ folder: dans } = await run(dir.folders.share(dan, dans, "cy", "viewer")));
  await run(dir.folders.move(bo, await doc(dir, "aaaaaaaa"), await again(dir, bo, dans)));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "editor", cy: "viewer", dan: "editor" });
  // A name is a folder of one's own only, where a document is filed by it: "Dan's" is no folder of bo's.
  expect((await dir.folders.find("bo", "dan's"))?.id).toBe(dans.id);
  expect(await dir.folders.find("bo", "dan's", true)).toBeNull();
  // Dan has it through his folder only: out of it he has it no more, so it goes in no other folder of his (and the
  // folder such a move names is not made). Once ada lets him view it, he still shares it only through his folder:
  // not into another shared one.
  const lent = "You have “Plan” only through the shared folder it is in: it can't go in another folder.";
  expect((await refusal(dir.folders.move(dan, await doc(dir, "aaaaaaaa"), "Mine"))).message).toBe(lent);
  expect((await dir.folders.list("dan")).map((f) => f.name)).toEqual(["Dan's"]);
  const { folder: more } = await run(dir.folders.share(dan, await run(dir.folders.make(dan, "More")), "cy", "viewer"));
  expect((await refusal(dir.folders.move(dan, await doc(dir, "aaaaaaaa"), more))).message).toBe(lent);
  await run(dir.share(ada, "aaaaaaaa", "dan", "viewer"));
  expect((await refusal(dir.folders.move(dan, await doc(dir, "aaaaaaaa"), more))).message).toBe(
    "You can share it only through the shared folder it is in. So you can't put “Plan” in a shared folder."
  );
  // (No longer dan's to view, it is in no folder of his: bo files it there again.)
  await run(dir.share(ada, "aaaaaaaa", "dan", null));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "editor" });
  await run(dir.folders.move(bo, await doc(dir, "aaaaaaaa"), await again(dir, bo, dans)));
  // The folder is not on ada's list. She takes her document out of it all the same; cy, its viewer, may not.
  expect(await listed(dir, "ada")).toMatchObject({ Plan: null });
  expect((await refusal(dir.folders.move(cy, await doc(dir, "aaaaaaaa"), null, true))).message).toBe(
    "Only the owner of the shared folder “Dan's”, and someone who can share “Plan”, can take it out."
  );
  await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), "Mine"));
  expect(await run(dir.folders.move(ada, await doc(dir, "aaaaaaaa"), null, true))).toMatchObject({
    from: { name: "Dan's", role: "none" },
    to: { name: "Mine", role: "owner" },
  });
  expect([await roles(dir, "aaaaaaaa"), await listed(dir, "ada")]).toMatchObject([{ ada: "owner", bo: "editor" }, { Plan: "Mine" }]);
  // It stays in a shared folder only while who put it there may share it: bo, made a viewer, may not.
  await run(dir.folders.move(bo, await doc(dir, "aaaaaaaa"), await again(dir, bo, dans)));
  await run(dir.share(ada, "aaaaaaaa", "bo", "viewer"));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "viewer" });
  expect(await listed(dir, "dan")).toEqual({});
  // Nor once who put it there is in the folder no more: with bo goes what he put there.
  await run(dir.share(ada, "aaaaaaaa", "bo", "editor"));
  await run(dir.folders.move(bo, await doc(dir, "aaaaaaaa"), await again(dir, bo, dans)));
  await run(dir.folders.share(dan, dans, "bo", null));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "editor" });
  await run(dir.folders.share(dan, await again(dir, dan, dans), "bo", "editor"));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "editor" });
  // Nor in a shared folder of bo's own, once ada lets no editor share it: what his folder gave him goes with it.
  const { folder: bos } = await run(dir.folders.share(bo, await run(dir.folders.make(bo, "Bo's")), "cy", "viewer"));
  await run(dir.folders.move(bo, await doc(dir, "aaaaaaaa"), bos));
  expect((await roles(dir, "aaaaaaaa")).cy).toBe("viewer");
  await run(dir.setEditorsShare(ada, await doc(dir, "aaaaaaaa"), false));
  expect(await roles(dir, "aaaaaaaa")).toEqual({ ada: "owner", bo: "editor" });
});

test("an admin who shares a folder with someone not let in yet is offered to add them, as with a document", async () => {
  const dir = fresh();
  await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
  const team = await run(dir.folders.make(ADMIN, "Team"));
  expect(await refusal(dir.folders.share(ADMIN, team, "new@example.com", "viewer"))).toEqual({
    message: "new@example.com doesn't have access to this Erga server yet.",
    offer: "Add new@example.com to this server and share",
  });
  expect((await run(dir.folders.share(ADMIN, team, "new@example.com", "viewer", { add: true }))).folder.people).toEqual([
    { login: "new@example.com", role: "viewer" },
  ]);
  // An agent asks its person before it lets someone sign in, as with share_document.
  const asks = FOLDER_OPERATIONS.find((o) => o.name == "share_folder")!.asks!;
  const args = { folder: "Team", login: "new@example.com", role: "viewer" };
  expect([asks(args), asks({ ...args, add_user: true })]).toEqual([
    null,
    "Let new@example.com sign in to this server, and share the folder Team with them",
  ]);
});

test("the folder tool says what it lacks: a folder of that name, a folder to end, a new name, the owner's say", async () => {
  const s = server();
  const [ada, bob] = [await person(s, "ada"), await person(s, "bob")];
  expect((await ada.tool("set_folder", { name: "Team" })).status).toBe(200);
  expect((await ada.tool("share_folder", { folder: "Team", login: "bob", role: "editor" })).status).toBe(200);
  const no = async (who: typeof ada, args: Record<string, unknown>) => (await who.tool("set_folder", args)).error;
  expect([
    await no(ada, { folder: "Nope", name: "Other" }),
    await no(ada, { delete: true }),
    await no(ada, { folder: "Team" }),
    await no(bob, { folder: "Team", name: "Ours" }),
  ]).toEqual([
    "You have no folder Nope.",
    "Name the folder to delete or leave.",
    "Give the folder's new name, delete or leave.",
    "Only ada can rename the folder “Team”.",
  ]);
});
