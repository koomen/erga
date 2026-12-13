// Document shares and who may use the server: a share with everyone on the server, a share by link, and a share
// with one person, who gets it only where the rule that is set lets them sign in (server/directory/directory.ts,
// sharee.ts). Who may sign in at all: access.test.ts.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import type { Vouched } from "../../../server/directory/index.ts";
import { quietConsole } from "../../helpers/quiet.ts";
import { ADMIN, fresh, github, google, group } from "../../helpers/sign-in.ts";

quietConsole();

test("link sharing is off by default; a share with everyone on the server needs none, opens for people who signed in only, and counts only while a rule names who signs in", async () => {
  const dir = fresh();
  await Effect.runPromise(dir.users.add(ADMIN, "ada"));
  await Effect.runPromise(dir.users.add(ADMIN, "cy"));
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1, expires: null });
  const doc = (await dir.get("aaaaaaaa"))!;
  const everyone = () => Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "*", "viewer"));
  const has = async (login: string) => (await dir.permissions("aaaaaaaa")).some((p) => p.login == login);
  expect(await dir.sharing()).toBe(false);
  // Link sharing off: the share link is refused, for the owner and so for their agent (one operation).
  await expect(Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "/s", "viewer"))).rejects.toThrow(
    "Link sharing is off on this server"
  );
  expect(await has("/s")).toBe(false);
  // The share with everyone is made all the same, and link sharing on or off changes nothing for it.
  await everyone();
  for (const on of [false, true, false]) {
    await Effect.runPromise(dir.setPublicSharing(ADMIN, on));
    expect([await dir.org(), await dir.access({ login: "cy" }, doc), await dir.access(null, doc)]).toEqual([true, "viewer", null]);
  }
  // Anyone signs in: the server has no organization. The share stays, and opens the document for nobody; no new one is made.
  await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
  expect([await dir.org(), await has("*")]).toEqual([false, true]);
  expect(await dir.access({ login: "cy" }, doc)).toBe(null);
  expect(await dir.decide({ login: "cy" }, doc, [{ login: "*", role: "viewer" }])).toBe(null);
  expect(await dir.access({ login: "ada" }, doc)).toBe("owner");
  await expect(everyone()).rejects.toThrow("This server lets anyone sign in");
  // A rule that names who signs in: it counts again, as before.
  for (const rule of ["group", "people"] as const) {
    await Effect.runPromise(dir.setSignIn(ADMIN, rule));
    expect([await dir.org(), await dir.access({ login: "cy" }, doc), await dir.access(null, doc)]).toEqual([true, "viewer", null]);
  }
  // Stopping the share is always allowed.
  await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
  await Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "*", null));
  expect(await has("*")).toBe(false);
  // Only admins turn link sharing on or off.
  await expect(Effect.runPromise(dir.setPublicSharing({ login: "ada" }, true))).rejects.toThrow("Only an admin");
});

test("a share with everyone on the server as an editor gives every signed-in user editor access", async () => {
  const dir = fresh();
  await Effect.runPromise(dir.users.add(ADMIN, "ada"));
  await dir.add({ id: "bbbbbbbb", owner: "ada", title: "Notes", created: 1, expires: null });
  await Effect.runPromise(dir.share({ login: "ada" }, "bbbbbbbb", "*", "editor"));
  await Effect.runPromise(dir.identities.createAccount("dee", google("g-dee", "dee@example.com")));
  expect(await dir.access({ login: "dee" }, (await dir.get("bbbbbbbb"))!)).toBe("editor");
});

test("a share goes only to someone who may sign in by the rule that is set, and the page says why not; one made before stays", async () => {
  const dir = fresh();
  await Effect.runPromise(dir.users.add(ADMIN, "ada"));
  await dir.add({ id: "cccccccc", owner: "ada", title: "Brief", created: 1, expires: null });
  const shareTo = (login: string) => Effect.runPromise(dir.share({ login: "ada" }, "cccccccc", login, "viewer"));
  const shared = async () => (await dir.permissions("cccccccc")).map((p) => p.login);
  // An admin's own document: what a refusal offers the admin who shares.
  await dir.add({ id: "eeeeeeee", owner: "koomen", title: "Notes", created: 1, expires: null });
  const adminShares = (login: string, o?: { add: boolean }) => Effect.runPromise(dir.share(ADMIN, "eeeeeeee", login, "viewer", o));
  /** What a refusal says, and what it offers an admin to do instead (none: null). */
  const refusal = (sharing: Promise<unknown>) =>
    sharing.then(
      () => null,
      (e: { message: string; offer?: string }) => ({ message: e.message, offer: e.offer ?? null })
    );
  // The listed people sign in (as a server starts). Nobody lets them in: refused, saying so.
  await expect(shareTo("nobody@example.net")).rejects.toThrow(
    "nobody@example.net doesn't have access to this Erga server yet. Ask an admin to add them, then share it again."
  );
  await expect(shareTo("nobody")).rejects.toThrow("There's no user nobody on this server");
  // A listed user: yes.
  await Effect.runPromise(dir.identities.createAccount("cal", google("g-cal", "cal@example.com"), { role: "user" }));
  await shareTo("cal");
  // By the address their sign-in verified: the share is their account's.
  expect((await shareTo("Cal@Example.com")).map((p) => p.login)).toEqual(["ada", "cal"]);
  // A user who isn't listed: no.
  await Effect.runPromise(dir.identities.createAccount("bea", google("g-bea", "bea@example.com")));
  await expect(shareTo("bea")).rejects.toThrow("bea doesn't have access");
  // Never signed in: no username yet, so by their address, if it may join: an admin listed it.
  await expect(shareTo("fox")).rejects.toThrow("Share it with their email address instead");
  await expect(shareTo("hal@example.net")).rejects.toThrow("doesn't have access");
  await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "hal@example.net" }, "user"));
  await shareTo("hal@example.net");
  // A group that is set lets nobody get a share while the listed people sign in: not its member, not its domain's address.
  await Effect.runPromise(dir.rules.set(ADMIN, { kind: "github_org", value: "acme" }));
  await Effect.runPromise(dir.identities.createAccount("dan", github(10, "dan", ["acme"])));
  await expect(shareTo("dan")).rejects.toThrow("dan doesn't have access");
  await Effect.runPromise(dir.rules.set(ADMIN, { kind: "workspace", value: "example.org" }));
  await expect(shareTo("gil@example.org")).rejects.toThrow("doesn't have access");
  // To an admin the refusal offers to list them and share; taken, they are listed, and the share is made.
  expect(await refusal(adminShares("bea"))).toEqual({
    message: "bea doesn't have access to this Erga server yet.",
    offer: "Add bea to this server and share",
  });
  expect((await adminShares("bea", { add: true })).map((p) => p.login)).toEqual(["koomen", "bea"]);
  expect((await dir.users.get("bea"))?.access).toBe(true);
  await shareTo("bea");

  // The group's members sign in: an organization's member, as their last sign-in recorded, yes; someone else, no.
  await group(dir, "github_org", "acme");
  await shareTo("dan");
  await Effect.runPromise(dir.identities.createAccount("eli", github(11, "eli", ["other"])));
  const GROUP_ONLY = "Only the members of this server's group can sign in.";
  await expect(shareTo("eli")).rejects.toThrow(`eli doesn't have access to this Erga server yet. ${GROUP_ONLY}`);
  // A listed person outside the group gets no new share, and an address that waits on the list none either. The
  // refusal offers an admin nothing, and adds nobody: a place on the list would let nobody in.
  await Effect.runPromise(dir.identities.createAccount("ned", google("g-ned", "ned@example.com"), { role: "user" }));
  await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "ivo@example.net" }, "user"));
  const waiting = (await Effect.runPromise(dir.people.list(ADMIN))).map((w) => w.handle);
  for (const to of ["ned", "eli", "ivo@example.net", "nobody@example.net"]) {
    const no = { message: `${to} doesn't have access to this Erga server yet. ${GROUP_ONLY}`, offer: null };
    expect(await refusal(shareTo(to))).toEqual(no);
    expect(await refusal(adminShares(to))).toEqual(no);
    expect(await refusal(adminShares(to, { add: true }))).toEqual(no);
  }
  expect([(await dir.users.get("eli"))?.access, (await Effect.runPromise(dir.people.list(ADMIN))).map((w) => w.handle)]).toEqual([
    false,
    waiting,
  ]);
  expect((await dir.permissions("eeeeeeee")).map((p) => p.login)).toEqual(["koomen", "bea"]);
  await expect(shareTo("fox")).rejects.toThrow("Share it with their email address instead");
  // An address an admin added as an admin joins whatever the rule (Directory.joining): it gets a share.
  await Effect.runPromise(dir.people.addUser(ADMIN, { provider: "google", handle: "zoe@example.net" }, "admin"));
  await shareTo("zoe@example.net");
  await Effect.runPromise(dir.share({ login: "ada" }, "cccccccc", "zoe@example.net", null));
  // The shares made before stay (sign-in still checks them).
  expect(await shared()).toEqual(["ada", "bea", "cal", "dan", "hal@example.net"]);
  // An address joins only when the group is a Workspace with its domain.
  await expect(shareTo("gil@example.org")).rejects.toThrow(`gil@example.org doesn't have access to this Erga server yet. ${GROUP_ONLY}`);
  await Effect.runPromise(dir.rules.set(ADMIN, { kind: "workspace", value: "example.org" }));
  await shareTo("gil@example.org");
  await expect(shareTo("gil@example.net")).rejects.toThrow(GROUP_ONLY);
  // Their first sign-in with that address verified takes it.
  const gil = google("g-gil", "gil@example.org", "example.org");
  await Effect.runPromise(dir.identities.createAccount("gil", gil));
  await dir.claimShares("gil", gil);
  expect(await shared()).toEqual(["ada", "bea", "cal", "dan", "gil", "hal@example.net"]);
  expect(await dir.access({ login: "gil" }, (await dir.get("cccccccc"))!)).toBe("viewer");
  // Anyone may sign in: anyone may get a share.
  await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
  await shareTo("fox");
  await shareTo("eli");
  // Shares made before stay when the rule changes (sign-in still checks them).
  await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
  expect(await shared()).toContain("fox");
  // Stopping a share is always allowed; so is an admin, whatever the rule.
  await Effect.runPromise(dir.share({ login: "ada" }, "cccccccc", "fox", null));
  await shareTo("koomen");
  await Effect.runPromise(dir.setSignIn(ADMIN, "group"));
  await Effect.runPromise(dir.share({ login: "ada" }, "cccccccc", "eli", null));
  await Effect.runPromise(dir.share({ login: "ada" }, "cccccccc", "koomen", null));
  await shareTo("koomen");
});

test("a share that waits under an address goes only to a sign-in that verified it: never an unverified or noreply one", async () => {
  const dir = fresh();
  await Effect.runPromise(dir.users.add(ADMIN, "ada"));
  await dir.add({ id: "dddddddd", owner: "ada", title: "Brief", created: 1, expires: null });
  await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
  for (const to of ["ivy@example.com", "ivy@users.noreply.github.com"])
    await Effect.runPromise(dir.share({ login: "ada" }, "dddddddd", to, "viewer"));
  const waiting = ["ada", "ivy@example.com", "ivy@users.noreply.github.com"];
  const ivy = (emails: { email: string; verified: boolean }[]): Vouched => ({ ...google("g-ivy", "ivy@example.com"), emails });
  // Her address unverified, and a noreply one (verified, as GitHub gives it): nothing moves.
  const unverified = ivy([
    { email: "ivy@example.com", verified: false },
    { email: "ivy@users.noreply.github.com", verified: true },
  ]);
  await Effect.runPromise(dir.identities.createAccount("ivy", unverified));
  await dir.claimShares("ivy", unverified);
  expect((await dir.permissions("dddddddd")).map((p) => p.login)).toEqual(waiting);
  expect(await dir.access({ login: "ivy" }, (await dir.get("dddddddd"))!)).toBe(null);
  // Verified at her next sign-in: that address's share is hers; the noreply one still waits.
  await dir.claimShares("ivy", ivy([{ email: "ivy@example.com", verified: true }]));
  expect((await dir.permissions("dddddddd")).map((p) => p.login)).toEqual(["ada", "ivy", "ivy@users.noreply.github.com"]);
  expect(await dir.access({ login: "ivy" }, (await dir.get("dddddddd"))!)).toBe("viewer");
});
