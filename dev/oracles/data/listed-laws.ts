// A person's list of documents (law listed; server/directory/lists.ts list): a small model of five documents (one
// of them a scratch one), their shares, their links and who holds each, beside the real directory on an in-memory
// database. A row of the list
// shows a document's title and address, so the law is about who has which row:
//   - a document is on someone's list when they have a permission of their own on it and did not archive it, or when
//     they hold its share link (they opened the link that is there now) while users may share by link, or when it
//     is shared with everyone on the server and they opened it, while not everyone may sign in;
//   - it is off again when the share is taken away, the link is reset or turned off, or an admin turns link sharing
//     off; where the deploy keeps link sharing off, a held link lists nothing; a share with everyone that is made
//     again lists it for nobody who opened the one before;
//   - the role a row says is the one Directory.access gives: the best of their own permission, everyone's while not
//     everyone may sign in, and the link's if they hold it;
//   - a document that is there with no permission of their own has no archive of theirs (`held`);
//   - a link that someone else holds gives a person nothing: their row says their own role;
//   - an opening lists a document only while its share with everyone stands;
//   - a share taken away takes what it gave alone: the document stays, with its role, by the other share;
//   - each document is there by its own shares and its own link alone, one row each, whatever the others have;
//   - a row says who has the document only as far as its reader may know: who may share it (its owner, and an editor
//     by name while editors may share) sees everyone it is shared with by name; anyone else sees its owner alone;
//     both see everyone's role and the link's, while those count, and who may change who has it: they themselves,
//     its owner alone, or its owner and its editors by name;
//   - a scratch document is on its owner's scratch list alone, whoever it is shared with and whoever holds its link.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { Directory } from "../../../server/directory/directory.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const IDS = ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd", "eeeeeeee"] as const;
/** The owner's scratch document. */
const SCRATCH = "cccccccc";
const READERS = ["bob", "cy"] as const;
type Reader = (typeof READERS)[number];
const Id = Schema.Literals(IDS);
const Who = Schema.Literals(READERS);
const Grant = Schema.Literals(["editor", "commenter", "viewer"]);
type Grant = typeof Grant.Type;
const Op = Schema.Union([
  // The owner shares a document with a person or with everyone who can sign in ("*"); no role: taken away.
  Schema.Struct({ t: Schema.Literal("share"), id: Id, to: Schema.Literals([...READERS, "*"]), role: Schema.NullOr(Grant) }),
  // The owner's share link: on with a role (`reset`: a new one in its place), or off.
  Schema.Struct({ t: Schema.Literal("link"), id: Id, role: Schema.NullOr(Grant), reset: Schema.Boolean }),
  // Someone opens the link a document has now.
  Schema.Struct({ t: Schema.Literal("open"), id: Id, who: Who }),
  // Someone opened a document at its address, as its page tells the directory (whether or not it opened for them).
  Schema.Struct({ t: Schema.Literal("seen"), id: Id, who: Who }),
  // An opening that is in the table whatever the document's shares (the code leaves none without the share).
  Schema.Struct({ t: Schema.Literal("stray"), id: Id, who: Who }),
  // An admin: whether users may share by link (off deletes every link); whether anyone may sign in.
  Schema.Struct({ t: Schema.Literal("sharing"), on: Schema.Boolean }),
  // The owner: whether the document's editors may share it.
  Schema.Struct({ t: Schema.Literal("editors"), id: Id, on: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("signIn"), anyone: Schema.Boolean }),
  // Someone moves a document into their archive, or back.
  Schema.Struct({ t: Schema.Literal("archive"), id: Id, who: Who, on: Schema.Boolean }),
]);
const History = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMaxLength(10)) });
type History = typeof History.Type;

const LAW = "listed";
const RANK = { viewer: 1, commenter: 2, editor: 3 } as const;
const top = (roles: (Grant | null | undefined | false)[]) =>
  roles.filter((r): r is Grant => !!r).sort((a, b) => RANK[b] - RANK[a])[0] ?? null;

/**
 * After a step: whether it was done, and each reader's list (`id:role`, `+held` for one there with no permission of
 * their own), their archive, their list where the deploy keeps link sharing off, and the scratch list of each of them
 * and of the owner. `shares`: who has each document on their list, as its row says it to them
 * (`id:people|everyone's role|the link's|who may share it`), and `lockedShares` where the deploy keeps link sharing off.
 */
interface Seen {
  ok: boolean;
  list: Record<Reader, string[]>;
  archived: Record<Reader, string[]>;
  locked: Record<Reader, string[]>;
  scratch: Record<Reader | "alice", string[]>;
  shares: Record<Reader | "alice", string[]>;
  lockedShares: Record<Reader | "alice", string[]>;
}

function model(plan: History): { steps: Seen[]; reached: Set<string> } {
  const perms = new Map<string, Map<string, Grant>>(IDS.map((id) => [id, new Map()]));
  const holders = new Map<string, Set<string>>();
  const archived = new Set<string>();
  // Who opened a document while it was shared with everyone, with no permission of their own.
  const seen = new Set<string>();
  let sharing = true,
    org = true;
  const reached = new Set<string>();
  const steps: Seen[] = [];
  /** One's row of a document on their list, or with `inArchive` in their archive; null: not there. */
  const row = (id: string, who: Reader, links: boolean, inArchive = false) => {
    const p = perms.get(id)!;
    const own = p.get(who);
    const link = links && holders.get(id)?.has(who) ? p.get("/s") : null;
    const all = org && seen.has(`${id}:${who}`) ? p.get("*") : null;
    // The owner's scratch document is on no list and in no archive of a reader's.
    if (id == SCRATCH) {
      if (own || link || all) reached.add("a-scratch-document-on-no-readers-list");
      return null;
    }
    if (own ? archived.has(`${id}:${who}`) != inArchive : inArchive || (!link && !all)) return null;
    const others = links && !link && (holders.get(id)?.size ?? 0) > 0 ? p.get("/s") : null;
    if (own && others && RANK[others] > RANK[own]) reached.add("a-link-someone-else-holds-gives-nothing");
    if (!own && link) reached.add("listed-by-its-link");
    if (!own && all && !link) reached.add("listed-by-everyones-share");
    if (own && link && RANK[link] > RANK[own]) reached.add("a-held-link-raises-the-role");
    if (org && p.get("*") && top([own, link]) != top([own, link, p.get("*")])) reached.add("everyones-share-raises-the-role");
    if (!org && p.get("*") && top([own, link]) != top([own, link, p.get("*")]))
      reached.add("anyone-signs-in-everyones-role-counts-for-nothing");
    return `${id}:${top([own, link, org && p.get("*")])}${own ? "" : "+held"}`;
  };
  const lists = (links: boolean, inArchive = false) =>
    Object.fromEntries(
      READERS.map((who) => [who, IDS.map((id) => row(id, who, links, inArchive)).filter((r) => r != null)])
    ) as Seen["list"];
  const editorsOff = new Set<string>();
  /** Who has a document, as its row says it to `who`. */
  const told = (id: string, who: Reader | "alice", links: boolean) => {
    const p = perms.get(id)!;
    const own = who == "alice" ? null : p.get(who);
    const role = top([own, links && holders.get(id)?.has(who) ? p.get("/s") : null, org && p.get("*")]);
    const sharer = who == "alice" || (role == "editor" && own == "editor" && !editorsOff.has(id));
    const others = READERS.filter((r) => r != who && p.has(r));
    if (who != "alice" && others.length)
      reached.add(
        sharer
          ? "who-may-share-sees-the-others"
          : own == "editor"
            ? "an-editor-who-may-not-share-sees-the-owner-alone"
            : role == "editor"
              ? "an-editor-by-everyones-share-or-the-link-sees-the-owner-alone"
              : own == "commenter"
                ? "a-commenter-by-name-sees-the-owner-alone"
                : "a-reader-sees-the-owner-alone"
      );
    const sharers = sharer ? "you" : editorsOff.has(id) ? "owner" : "editors";
    if (who != "alice" && !sharer) reached.add(`told-that-${sharers == "owner" ? "the-owner-alone-shares-it" : "its-editors-share-it"}`);
    const people = [...(who == "alice" ? [] : ["alice=owner"]), ...(sharer ? others.map((r) => `${r}=${p.get(r)}`) : [])];
    return `${id}:${people.join(",")}|${(org && p.get("*")) || ""}|${(links && p.get("/s")) || ""}|${sharers}`;
  };
  const shares = (links: boolean) =>
    ({
      alice: IDS.filter((id) => id != SCRATCH).map((id) => told(id, "alice", links)),
      ...Object.fromEntries(READERS.map((who) => [who, IDS.filter((id) => row(id, who, links) != null).map((id) => told(id, who, links))])),
    }) as Seen["shares"];
  const sharedWithAll = (id: string) => id != SCRATCH && perms.get(id)!.has("*");
  /** The roles of the links that someone holds, of documents that are on their list by the link alone. */
  const heldRoles = (who: string) =>
    new Set(IDS.filter((id) => id != SCRATCH && sharing && listedByLink(who, id)).map((id) => perms.get(id)!.get("/s")));
  const listedByLink = (who: string, id: string) => !perms.get(id)!.has(who) && !!holders.get(id)?.has(who);
  for (const op of plan.ops) {
    let ok = true;
    if (op.t == "share") {
      // (A share with everyone is refused while anyone may sign in; taking it away is not.)
      ok = !(op.to == "*" && op.role && !org);
      if (ok && op.role) perms.get(op.id)!.set(op.to, op.role);
      else if (ok) {
        const stays = org && sharedWithAll(op.id) && seen.has(`${op.id}:${op.to}`);
        if (perms.get(op.id)!.has(op.to) && op.to != "*")
          reached.add(stays ? "unshared-still-listed-by-everyones-share" : "unshared-off-the-list");
        if (op.to == "*") {
          if (org && READERS.some((who) => seen.has(`${op.id}:${who}`) && !perms.get(op.id)!.has(who)))
            reached.add("everyones-share-gone-off-the-list");
          if (sharing && READERS.some((who) => seen.has(`${op.id}:${who}`) && listedByLink(who, op.id)))
            reached.add("everyones-share-gone-the-held-link-stays");
          for (const who of READERS) seen.delete(`${op.id}:${who}`);
        }
        perms.get(op.id)!.delete(op.to);
        archived.delete(`${op.id}:${op.to}`);
      }
    } else if (op.t == "link") {
      ok = !(op.role && !sharing);
      const had = [...(holders.get(op.id) ?? [])].some((who) => listedByLink(who, op.id));
      if (ok && !op.role) {
        if (had) reached.add("link-off-off-the-list");
        if (org && sharedWithAll(op.id) && READERS.some((who) => listedByLink(who, op.id) && seen.has(`${op.id}:${who}`)))
          reached.add("the-link-gone-everyones-share-stays");
        perms.get(op.id)!.delete("/s");
        holders.delete(op.id);
      } else if (ok) {
        if (!holders.has(op.id) || op.reset) {
          if (had) reached.add("link-reset-off-the-list");
          holders.set(op.id, new Set());
        }
        perms.get(op.id)!.set("/s", op.role!);
      }
    } else if (op.t == "open") {
      ok = !!holders.get(op.id);
      holders.get(op.id)?.add(op.who);
    } else if (op.t == "seen") {
      // Kept only where the document is shared with everyone.
      if (perms.get(op.id)!.has("*")) seen.add(`${op.id}:${op.who}`);
      else if (!perms.get(op.id)!.has("*")) reached.add("seen-with-no-such-share-keeps-nothing");
    } else if (op.t == "stray") {
      seen.add(`${op.id}:${op.who}`);
      if (!perms.get(op.id)!.has("*") && !perms.get(op.id)!.has(op.who)) reached.add("an-opening-without-the-share-lists-nothing");
    } else if (op.t == "editors") {
      if (op.on) editorsOff.delete(op.id);
      else editorsOff.add(op.id);
    } else if (op.t == "sharing") {
      if (!op.on) {
        if (IDS.some((id) => READERS.some((who) => listedByLink(who, id)))) reached.add("link-sharing-off-off-the-list");
        for (const id of IDS) perms.get(id)!.delete("/s");
        holders.clear();
      }
      sharing = op.on;
    } else if (op.t == "signIn") {
      if (op.anyone && org && IDS.some((id) => READERS.some((who) => row(id, who, true)?.endsWith("+held") && !listedByLink(who, id))))
        reached.add("anyone-signs-in-off-the-list");
      org = !op.anyone;
    } else {
      ok = perms.get(op.id)!.has(op.who);
      if (!ok && listedByLink(op.who, op.id)) reached.add("there-by-its-link-no-archive");
      if (ok && op.on) archived.add(`${op.id}:${op.who}`);
      else if (ok) archived.delete(`${op.id}:${op.who}`);
      if (ok && op.on) reached.add("archived-off-the-list");
    }
    if (READERS.some((who) => heldRoles(who).size > 1)) reached.add("two-held-links-each-with-its-own-role");
    const list = lists(true);
    const locked = lists(false);
    if (READERS.some((who) => list[who].length > locked[who].length)) reached.add("kept-off-by-the-deploy-not-listed");
    steps.push({
      ok,
      list,
      archived: lists(true, true),
      locked,
      scratch: { bob: [], cy: [], alice: [`${SCRATCH}:owner`] },
      shares: shares(true),
      lockedShares: shares(false),
    });
  }
  return { steps, reached };
}

/** A trace whose step `i` is changed. */
const says = (i: number, change: (seen: Seen) => Seen) => (trace: Observation[]) =>
  trace.map((o) => (o.checkpoint == `step:${i}` ? { ...o, value: change(o.value as Seen) } : o));

const OPTIONS = { admins: ["admin"], local: true, credentialSecret: "the-oracle's" };

defineOracle<History, History, Seen[]>({
  id: "data.listed",
  owns: ["server/directory/lists.ts"],
  law: {
    id: LAW,
    statement:
      "A document is on a person's list exactly while they have a permission of their own on it that they did not archive, or hold its share link while users may share by link; the role its row says is the one Directory.access gives them; a document there by its link alone has no archive of theirs; a link that someone else holds gives a person nothing; a scratch document is on its owner's scratch list alone.",
    authority: "server/directory/lists.ts (list, archive); server/directory/directory.ts (access, decide, openLink, share)",
  },
  arbitrary: Arbitrary.schema(History),
  histories: {
    fixedSeeds: [4, 9],
    runs: 40,
    fixed: [
      {
        // Bob opens a link: the document is on his list until the link is reset, then until it is turned off, then
        // until link sharing is.
        name: "a-held-link-lists-the-document-until-it-goes",
        enters: [
          "listed-by-its-link",
          "link-reset-off-the-list",
          "link-off-off-the-list",
          "link-sharing-off-off-the-list",
          "there-by-its-link-no-archive",
          "kept-off-by-the-deploy-not-listed",
        ],
        history: {
          ops: [
            { t: "link", id: "aaaaaaaa", role: "viewer", reset: false },
            { t: "open", id: "aaaaaaaa", who: "bob" },
            { t: "archive", id: "aaaaaaaa", who: "bob", on: true },
            { t: "link", id: "aaaaaaaa", role: "viewer", reset: true },
            { t: "open", id: "aaaaaaaa", who: "bob" },
            { t: "link", id: "aaaaaaaa", role: null, reset: false },
            { t: "link", id: "bbbbbbbb", role: "editor", reset: false },
            { t: "open", id: "bbbbbbbb", who: "bob" },
            { t: "sharing", on: false },
            { t: "sharing", on: true },
          ],
        },
      },
      {
        // Bob opens a document that is shared with everyone: it is on his list while that share stands and counts.
        // One he opened before it was so shared is not; nor one whose share was made again after he opened it.
        name: "a-document-shared-with-everyone-is-listed-once-opened",
        enters: [
          "listed-by-everyones-share",
          "everyones-share-gone-off-the-list",
          "anyone-signs-in-off-the-list",
          "seen-with-no-such-share-keeps-nothing",
        ],
        history: {
          ops: [
            { t: "seen", id: "aaaaaaaa", who: "bob" },
            { t: "share", id: "aaaaaaaa", to: "*", role: "commenter" },
            { t: "seen", id: "aaaaaaaa", who: "bob" },
            { t: "signIn", anyone: true },
            { t: "signIn", anyone: false },
            { t: "archive", id: "aaaaaaaa", who: "bob", on: true },
            { t: "share", id: "aaaaaaaa", to: "*", role: null },
            { t: "share", id: "aaaaaaaa", to: "*", role: "viewer" },
          ],
        },
      },
      {
        // An opening of Bob's is in the table, and the document is not shared with everyone (another one is): it is
        // not on his list.
        name: "an-opening-without-everyones-share-lists-nothing",
        enters: ["an-opening-without-the-share-lists-nothing"],
        history: {
          ops: [
            { t: "share", id: "bbbbbbbb", to: "*", role: "viewer" },
            { t: "stray", id: "aaaaaaaa", who: "bob" },
          ],
        },
      },
      {
        // Bob opens a document that is not shared with everyone, while another one is: nothing is kept, so it is not
        // on his list when it is shared with everyone later.
        name: "an-opening-is-kept-by-the-documents-own-share-alone",
        enters: ["seen-with-no-such-share-keeps-nothing"],
        history: {
          ops: [
            { t: "share", id: "bbbbbbbb", to: "*", role: "viewer" },
            { t: "seen", id: "aaaaaaaa", who: "bob" },
            { t: "share", id: "aaaaaaaa", to: "*", role: "viewer" },
          ],
        },
      },
      {
        // Bob opened two documents that are shared with everyone. The share of one is taken away: the other stays.
        name: "a-share-with-everyone-gone-takes-its-own-openings-alone",
        enters: ["everyones-share-gone-off-the-list", "listed-by-everyones-share"],
        history: {
          ops: [
            { t: "share", id: "aaaaaaaa", to: "*", role: "viewer" },
            { t: "share", id: "bbbbbbbb", to: "*", role: "commenter" },
            { t: "seen", id: "aaaaaaaa", who: "bob" },
            { t: "seen", id: "bbbbbbbb", who: "bob" },
            { t: "share", id: "aaaaaaaa", to: "*", role: null },
          ],
        },
      },
      {
        // One document is shared with everyone, to view, and by link, to edit, and Cy opened both. The share with
        // everyone is taken away: Cy keeps the document, an editor by the link. It is made and opened again, and the
        // link is taken away: Cy keeps it, a viewer by everyone's share.
        name: "a-share-gone-leaves-what-the-other-gave",
        enters: ["everyones-share-gone-the-held-link-stays", "the-link-gone-everyones-share-stays"],
        history: {
          ops: [
            { t: "share", id: "aaaaaaaa", to: "*", role: "viewer" },
            { t: "link", id: "aaaaaaaa", role: "editor", reset: false },
            { t: "open", id: "aaaaaaaa", who: "cy" },
            { t: "seen", id: "aaaaaaaa", who: "cy" },
            { t: "share", id: "aaaaaaaa", to: "*", role: null },
            { t: "share", id: "aaaaaaaa", to: "*", role: "viewer" },
            { t: "seen", id: "aaaaaaaa", who: "cy" },
            { t: "link", id: "aaaaaaaa", role: null, reset: false },
          ],
        },
      },
      {
        // Bob has a share by name on a document that is shared with everyone, and both he and Cy open it: each has
        // one row. Bob's share is taken away: the document stays on his list, by everyone's share.
        name: "a-share-by-name-gone-the-opened-document-stays",
        enters: ["unshared-still-listed-by-everyones-share", "listed-by-everyones-share"],
        history: {
          ops: [
            { t: "share", id: "aaaaaaaa", to: "*", role: "viewer" },
            { t: "share", id: "aaaaaaaa", to: "bob", role: "editor" },
            { t: "seen", id: "aaaaaaaa", who: "bob" },
            { t: "seen", id: "aaaaaaaa", who: "cy" },
            { t: "share", id: "aaaaaaaa", to: "bob", role: null },
          ],
        },
      },
      {
        // Cy has a share by name; the link and everyone's share give more; archived, it is off the list.
        name: "the-rows-role-is-the-best-of-the-three",
        enters: [
          "a-held-link-raises-the-role",
          "everyones-share-raises-the-role",
          "anyone-signs-in-everyones-role-counts-for-nothing",
          "archived-off-the-list",
          "unshared-off-the-list",
        ],
        history: {
          ops: [
            { t: "share", id: "aaaaaaaa", to: "cy", role: "viewer" },
            { t: "link", id: "aaaaaaaa", role: "commenter", reset: false },
            { t: "open", id: "aaaaaaaa", who: "cy" },
            { t: "share", id: "aaaaaaaa", to: "*", role: "editor" },
            { t: "signIn", anyone: true },
            { t: "signIn", anyone: false },
            { t: "archive", id: "aaaaaaaa", who: "cy", on: true },
            { t: "archive", id: "aaaaaaaa", who: "cy", on: false },
            { t: "share", id: "aaaaaaaa", to: "cy", role: null },
          ],
        },
      },
      {
        // Bob has a viewer's share by name; the link gives an editor's role, and Cy opens it: Bob's row stays a viewer's.
        name: "a-link-someone-else-holds-gives-nothing",
        enters: ["a-link-someone-else-holds-gives-nothing", "listed-by-its-link"],
        history: {
          ops: [
            { t: "share", id: "aaaaaaaa", to: "bob", role: "viewer" },
            { t: "link", id: "aaaaaaaa", role: "editor", reset: false },
            { t: "open", id: "aaaaaaaa", who: "cy" },
          ],
        },
      },
      {
        // The owner's scratch document, shared with Bob by name and with everyone, its link opened by Cy: on the
        // owner's scratch list alone.
        name: "a-scratch-document-is-on-its-owners-scratch-list-alone",
        enters: ["a-scratch-document-on-no-readers-list"],
        history: {
          ops: [
            { t: "share", id: "cccccccc", to: "bob", role: "editor" },
            { t: "link", id: "cccccccc", role: "viewer", reset: false },
            { t: "open", id: "cccccccc", who: "cy" },
            { t: "share", id: "cccccccc", to: "*", role: "commenter" },
            { t: "archive", id: "cccccccc", who: "bob", on: true },
          ],
        },
      },
      {
        // Four documents, each by its own shares. A: everyone an editor, and an editors' link that Cy opened. B: Cy a
        // viewer by name, and a commenters' link that only Bob opened. C: an editors' link that Cy opened. D: a
        // viewers' link that Cy opened. Cy's list is A editor (held), B viewer, C editor (held), D viewer (held): one
        // row each, and no document has anything from another's share or link.
        name: "each-document-by-its-own-shares-and-link",
        enters: ["two-held-links-each-with-its-own-role", "a-link-someone-else-holds-gives-nothing"],
        history: {
          ops: [
            { t: "share", id: "aaaaaaaa", to: "*", role: "editor" },
            { t: "link", id: "aaaaaaaa", role: "editor", reset: false },
            { t: "open", id: "aaaaaaaa", who: "cy" },
            { t: "share", id: "bbbbbbbb", to: "cy", role: "viewer" },
            { t: "link", id: "bbbbbbbb", role: "commenter", reset: false },
            { t: "open", id: "bbbbbbbb", who: "bob" },
            { t: "link", id: "dddddddd", role: "editor", reset: false },
            { t: "open", id: "dddddddd", who: "cy" },
            { t: "link", id: "eeeeeeee", role: "viewer", reset: false },
            { t: "open", id: "eeeeeeee", who: "cy" },
          ],
        },
      },
      {
        // Cy is a commenter by name beside Bob, an editor by name: her row names the owner alone.
        name: "a-commenter-by-name-is-told-the-owner-alone",
        enters: ["a-commenter-by-name-sees-the-owner-alone"],
        history: {
          ops: [
            { t: "share", id: "aaaaaaaa", to: "bob", role: "editor" },
            { t: "share", id: "aaaaaaaa", to: "cy", role: "commenter" },
          ],
        },
      },
      {
        // Bob is an editor by name and Cy a viewer: Bob's row names Cy, Cy's names the owner alone. The owner turns
        // off editors' sharing: Bob's names the owner alone, and Cy's still does when everyone is an editor. Both see
        // everyone's role and the link's. Another document, shared with Cy alone, names nobody of this one.
        name: "a-row-names-the-others-only-to-who-may-share",
        enters: [
          "who-may-share-sees-the-others",
          "a-reader-sees-the-owner-alone",
          "an-editor-who-may-not-share-sees-the-owner-alone",
          "an-editor-by-everyones-share-or-the-link-sees-the-owner-alone",
          "told-that-the-owner-alone-shares-it",
          "told-that-its-editors-share-it",
        ],
        history: {
          ops: [
            { t: "share", id: "aaaaaaaa", to: "bob", role: "editor" },
            { t: "share", id: "aaaaaaaa", to: "cy", role: "viewer" },
            { t: "editors", id: "aaaaaaaa", on: false },
            { t: "editors", id: "aaaaaaaa", on: true },
            { t: "share", id: "aaaaaaaa", to: "*", role: "editor" },
            { t: "link", id: "aaaaaaaa", role: "commenter", reset: false },
            { t: "share", id: "bbbbbbbb", to: "cy", role: "editor" },
          ],
        },
      },
    ],
    // Random histories that start with two readers, one of them holding a link that gives more than the other's share.
    constructed: [
      {
        name: "two-readers-one-holds-a-higher-link",
        enters: ["a-link-someone-else-holds-gives-nothing"],
        bases: 6,
        build: (base) => ({
          ops: [
            { t: "share", id: "aaaaaaaa", to: "bob", role: "viewer" },
            { t: "link", id: "aaaaaaaa", role: "editor", reset: false },
            { t: "open", id: "aaaaaaaa", who: "cy" },
            ...base.ops.slice(0, 7),
          ],
        }),
      },
    ],
  },
  states: [
    "listed-by-its-link",
    "link-reset-off-the-list",
    "link-off-off-the-list",
    "link-sharing-off-off-the-list",
    "there-by-its-link-no-archive",
    "kept-off-by-the-deploy-not-listed",
    "a-held-link-raises-the-role",
    "everyones-share-raises-the-role",
    "anyone-signs-in-everyones-role-counts-for-nothing",
    "archived-off-the-list",
    "unshared-off-the-list",
    "a-link-someone-else-holds-gives-nothing",
    "a-scratch-document-on-no-readers-list",
    "listed-by-everyones-share",
    "everyones-share-gone-off-the-list",
    "anyone-signs-in-off-the-list",
    "seen-with-no-such-share-keeps-nothing",
    "unshared-still-listed-by-everyones-share",
    "two-held-links-each-with-its-own-role",
    "an-opening-without-the-share-lists-nothing",
    "everyones-share-gone-the-held-link-stays",
    "the-link-gone-everyones-share-stays",
    "who-may-share-sees-the-others",
    "a-reader-sees-the-owner-alone",
    "a-commenter-by-name-sees-the-owner-alone",
    "an-editor-who-may-not-share-sees-the-owner-alone",
    "an-editor-by-everyones-share-or-the-link-sees-the-owner-alone",
    "told-that-the-owner-alone-shares-it",
    "told-that-its-editors-share-it",
  ],
  model: (plan) => model(plan).steps,
  reached: (plan) => model(plan).reached,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        const sql = memory();
        const dir = new Directory(sql, { ...OPTIONS, defaults: { public_sharing: true } });
        const admin = { login: "admin", admin: true };
        const alice = { login: "alice" };
        for (const id of IDS)
          await dir.add({ id, owner: "alice", title: id, created: 1, ...(id == SCRATCH ? { scratch: true, expires: 9e15 } : {}) });
        const done = (did: Promise<unknown>) =>
          did.then(
            () => true,
            () => false
          );
        /** One reader's list on a directory: each row, which says the role access gives. */
        const rows = async (on: Directory, who: Reader | "alice", view?: "archived" | "scratch") => {
          const out: string[] = [];
          for (const d of await on.lists.list(who, view ? { view } : {})) {
            const role = await on.access({ login: who }, d);
            if (role != d.role) throw new Error(`${who}'s row of ${d.id} says ${d.role}, and access gives ${role}`);
            out.push(`${d.id}:${d.role}${d.held ? "+held" : ""}`);
          }
          return out.sort();
        };
        /** Who has each document on someone's list, as its row says it to them. */
        const told = async (on: Directory, who: Reader | "alice") =>
          (await on.lists.list(who))
            .map(
              (d) =>
                `${d.id}:${d.shares.people.map((p) => `${p.login}=${p.role}`).join(",")}|${d.shares.everyone ?? ""}|${d.shares.link ?? ""}|${d.shares.sharers}`
            )
            .sort();
        for (const [i, op] of plan.ops.entries()) {
          const ok =
            op.t == "share"
              ? await done(Effect.runPromise(dir.share(alice, op.id, op.to, op.role)))
              : op.t == "link"
                ? await done(Effect.runPromise(dir.share(alice, op.id, "/s", op.role, { reset: op.reset })))
                : op.t == "open"
                  ? !!(await dir.openLink({ login: op.who }, (await dir.links.token(op.id)) ?? "no-such-link"))
                  : op.t == "seen"
                    ? await done(dir.links.seen(op.id, op.who))
                    : op.t == "stray"
                      ? await done(
                          sql.run("INSERT OR IGNORE INTO everyone_visits (doc_id, login, opened) VALUES (?1, ?2, 1)", op.id, op.who)
                        )
                      : op.t == "editors"
                        ? await done(Effect.runPromise(dir.setEditorsShare(alice, { id: op.id, owner: "alice" }, op.on)))
                        : op.t == "sharing"
                          ? await done(Effect.runPromise(dir.setPublicSharing(admin, op.on)))
                          : op.t == "signIn"
                            ? await done(Effect.runPromise(dir.setSignIn(admin, op.anyone ? "anyone" : "people")))
                            : await done(Effect.runPromise(dir.lists.archive(op.id, op.who, op.on)));
          // The same database where the deploy keeps link sharing off (read afresh: it remembers no setting).
          const locked = new Directory(sql, { ...OPTIONS, locked: { public_sharing: false } });
          const each = async (of: (who: Reader) => Promise<string[]>) => {
            const out = {} as Record<Reader, string[]>;
            for (const who of READERS) out[who] = await of(who);
            return out;
          };
          observe(`step:${i}`, {
            ok,
            list: await each((who) => rows(dir, who)),
            archived: await each((who) => rows(dir, who, "archived")),
            locked: await each((who) => rows(locked, who)),
            scratch: { ...(await each((who) => rows(dir, who, "scratch"))), alice: await rows(dir, "alice", "scratch") },
            shares: { ...(await each((who) => told(dir, who))), alice: await told(dir, "alice") },
            lockedShares: { ...(await each((who) => told(locked, who))), alice: await told(locked, "alice") },
          } satisfies Seen);
        }
      },
    },
  ],
  check: (_plan, trace, expected) =>
    differs(
      LAW,
      "steps",
      trace.filter((o) => o.checkpoint.startsWith("step:")).map((o) => o.value),
      expected
    ) ?? pass,
  calibrations: [
    {
      // The share with everyone, gone, takes the link Cy holds with it: the document is off her list.
      name: "catches-a-held-link-gone-with-everyones-share",
      law: LAW,
      history: "a-share-gone-leaves-what-the-other-gave",
      corrupt: says(4, (s) => ({ ...s, list: { ...s.list, cy: [] } })),
    },
    {
      // The link, gone, takes Cy's opening by everyone's share with it: the document is off her list.
      name: "catches-an-opening-gone-with-the-link",
      law: LAW,
      history: "a-share-gone-leaves-what-the-other-gave",
      corrupt: says(7, (s) => ({ ...s, list: { ...s.list, cy: [] } })),
    },
    {
      // Cy, a viewer, reads on her row that Bob is an editor.
      name: "catches-a-readers-row-naming-the-others",
      law: LAW,
      history: "a-row-names-the-others-only-to-who-may-share",
      corrupt: says(1, (s) => ({ ...s, shares: { ...s.shares, cy: ["aaaaaaaa:alice=owner,bob=editor|||editors"] } })),
    },
    {
      // Cy, a commenter by name, reads on her row that Bob is an editor.
      name: "catches-a-commenter-by-name-naming-the-others",
      law: LAW,
      history: "a-commenter-by-name-is-told-the-owner-alone",
      corrupt: says(1, (s) => ({ ...s, shares: { ...s.shares, cy: ["aaaaaaaa:alice=owner,bob=editor|||editors"] } })),
    },
    {
      // Bob, an editor who may not share, reads on his row that Cy is a viewer.
      name: "catches-an-editor-who-may-not-share-naming-the-others",
      law: LAW,
      history: "a-row-names-the-others-only-to-who-may-share",
      corrupt: says(2, (s) => ({ ...s, shares: { ...s.shares, bob: ["aaaaaaaa:alice=owner,cy=viewer|||owner"] } })),
    },
    {
      // Cy, an editor by everyone's share, reads on her row that Bob is an editor.
      name: "catches-an-editor-by-everyones-share-naming-the-others",
      law: LAW,
      history: "a-row-names-the-others-only-to-who-may-share",
      corrupt: says(4, (s) => ({ ...s, shares: { ...s.shares, cy: ["aaaaaaaa:alice=owner,bob=editor|editor||editors"] } })),
    },
    {
      // Cy's row of another document, hers to share, names Bob, who has only the first.
      name: "catches-a-row-naming-another-documents-people",
      law: LAW,
      history: "a-row-names-the-others-only-to-who-may-share",
      corrupt: says(6, (s) => ({
        ...s,
        shares: { ...s.shares, cy: s.shares.cy.map((r) => (r.startsWith("bbbbbbbb") ? "bbbbbbbb:alice=owner,bob=editor|||you" : r)) },
      })),
    },
    {
      // Cy, a viewer, reads on her row that she may share the document.
      name: "catches-a-reader-told-that-they-may-share",
      law: LAW,
      history: "a-row-names-the-others-only-to-who-may-share",
      corrupt: says(1, (s) => ({ ...s, shares: { ...s.shares, cy: ["aaaaaaaa:alice=owner|||you"] } })),
    },
    {
      // With editors' sharing off, Cy reads on her row that the document's editors may share it.
      name: "catches-a-row-saying-that-editors-share-what-only-the-owner-may",
      law: LAW,
      history: "a-row-names-the-others-only-to-who-may-share",
      corrupt: says(2, (s) => ({ ...s, shares: { ...s.shares, cy: ["aaaaaaaa:alice=owner|||editors"] } })),
    },
    {
      // An opening from before the share, kept by another document's share, lists the document.
      name: "catches-an-opening-kept-by-another-documents-share",
      law: LAW,
      history: "an-opening-is-kept-by-the-documents-own-share-alone",
      corrupt: says(2, (s) => ({ ...s, list: { ...s.list, bob: ["aaaaaaaa:viewer+held"] } })),
    },
    {
      // One document's share with everyone, gone, takes the other off Bob's list too.
      name: "catches-another-documents-openings-gone-with-a-share",
      law: LAW,
      history: "a-share-with-everyone-gone-takes-its-own-openings-alone",
      corrupt: says(4, (s) => ({ ...s, list: { ...s.list, bob: [] } })),
    },
    {
      // An opening with no share with everyone puts the document on Bob's list.
      name: "catches-a-row-by-an-opening-without-the-share",
      law: LAW,
      history: "an-opening-without-everyones-share-lists-nothing",
      corrupt: says(1, (s) => ({ ...s, list: { ...s.list, bob: ["aaaaaaaa:viewer+held"] } })),
    },
    {
      // Bob's share by name was taken away: the document he opened, shared with everyone, is off his list.
      name: "catches-an-opened-document-gone-with-the-share-by-name",
      law: LAW,
      history: "a-share-by-name-gone-the-opened-document-stays",
      corrupt: says(4, (s) => ({ ...s, list: { ...s.list, bob: [] } })),
    },
    {
      // Cy's row of D, a viewers' link, says the editor's role of C's link.
      name: "catches-a-role-from-another-documents-link",
      law: LAW,
      history: "each-document-by-its-own-shares-and-link",
      corrupt: says(9, (s) => ({
        ...s,
        list: { ...s.list, cy: ["aaaaaaaa:editor+held", "bbbbbbbb:viewer", "dddddddd:editor+held", "eeeeeeee:editor+held"] },
      })),
    },
    {
      // A document is on Cy's list twice.
      name: "catches-a-document-listed-twice",
      law: LAW,
      history: "each-document-by-its-own-shares-and-link",
      corrupt: says(9, (s) => ({ ...s, list: { ...s.list, cy: [...s.list.cy, "eeeeeeee:viewer+held"] } })),
    },
    {
      // Cy opened the editor's link: Bob's row, a viewer's by name, says editor.
      name: "catches-a-role-from-a-link-someone-else-holds",
      law: LAW,
      history: "a-link-someone-else-holds-gives-nothing",
      corrupt: says(2, (s) => ({ ...s, list: { ...s.list, bob: ["aaaaaaaa:editor"] } })),
    },
    {
      // Cy opened the scratch document's link, and has it on his scratch list.
      name: "catches-someone-elses-scratch-document-on-a-scratch-list",
      law: LAW,
      history: "a-scratch-document-is-on-its-owners-scratch-list-alone",
      corrupt: says(2, (s) => ({ ...s, scratch: { ...s.scratch, cy: ["cccccccc:viewer+held"] } })),
    },
    {
      // The link was reset: Bob still has the row.
      name: "catches-a-row-after-the-link-was-reset",
      law: LAW,
      history: "a-held-link-lists-the-document-until-it-goes",
      corrupt: says(3, (s) => ({ ...s, list: { ...s.list, bob: ["aaaaaaaa:viewer+held"] } })),
    },
    {
      // Bob opened the link, and the document is not on his list.
      name: "catches-a-held-link-that-lists-nothing",
      law: LAW,
      history: "a-held-link-lists-the-document-until-it-goes",
      corrupt: says(1, (s) => ({ ...s, list: { ...s.list, bob: [] } })),
    },
    {
      // Where the deploy keeps link sharing off, the held link listed the document.
      name: "catches-a-row-by-a-link-the-deploy-keeps-off",
      law: LAW,
      history: "a-held-link-lists-the-document-until-it-goes",
      corrupt: says(1, (s) => ({ ...s, locked: { ...s.locked, bob: ["aaaaaaaa:viewer+held"] } })),
    },
    {
      // The share with everyone was made again: Bob, who opened the one before, has the row.
      name: "catches-a-row-by-a-share-with-everyone-made-again",
      law: LAW,
      history: "a-document-shared-with-everyone-is-listed-once-opened",
      corrupt: says(7, (s) => ({ ...s, list: { ...s.list, bob: ["aaaaaaaa:viewer+held"] } })),
    },
    {
      // Bob opened it before it was shared with everyone, and has the row once it is.
      name: "catches-a-row-for-someone-who-never-opened-the-share",
      law: LAW,
      history: "a-document-shared-with-everyone-is-listed-once-opened",
      corrupt: says(1, (s) => ({ ...s, list: { ...s.list, bob: ["aaaaaaaa:commenter+held"] } })),
    },
    {
      // Cy's row says the role of his own share, not the link's that he holds.
      name: "catches-a-row-with-a-lesser-role",
      law: LAW,
      history: "the-rows-role-is-the-best-of-the-three",
      corrupt: says(2, (s) => ({ ...s, list: { ...s.list, cy: ["aaaaaaaa:viewer"] } })),
    },
  ],
  determinism: false,
});
