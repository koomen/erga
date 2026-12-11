// A person's list of documents (law listed; server/directory/lists.ts list): a small model of five documents (one
// of them a scratch one), their shares, their links and who holds each, beside the real directory on an in-memory
// database. A row of the list
// shows a document's title and address, so the law is about who has which row:
//   - a document is on someone's list when they have a permission of their own on it and did not archive it, or when
//     they hold its share link (they opened the link that is there now) while users may share by link;
//   - it is off again when the share is taken away, the link is reset or turned off, or an admin turns link sharing
//     off; where the deploy keeps link sharing off, a held link lists nothing;
//   - the role a row says is the one Directory.access gives: the best of their own permission, everyone's while not
//     everyone may sign in, and the link's if they hold it;
//   - a document that is there by its link alone has no archive of theirs (`held`);
//   - a link that someone else holds gives a person nothing: their row says their own role;
//   - each document is there by its own shares and its own link alone, one row each, whatever the others have;
//   - a scratch document is on its owner's scratch list alone, whoever it is shared with and whoever holds its link.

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
  // An admin: whether users may share by link (off deletes every link); whether anyone may sign in.
  Schema.Struct({ t: Schema.Literal("sharing"), on: Schema.Boolean }),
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
 * After a step: whether it was done, and each reader's list (`id:role`, `+link` for one there by its link alone), their
 * archive, their list where the deploy keeps link sharing off, and the scratch list of each of them and of the owner.
 */
interface Seen {
  ok: boolean;
  list: Record<Reader, string[]>;
  archived: Record<Reader, string[]>;
  locked: Record<Reader, string[]>;
  scratch: Record<Reader | "alice", string[]>;
}

function model(plan: History): { steps: Seen[]; reached: Set<string> } {
  const perms = new Map<string, Map<string, Grant>>(IDS.map((id) => [id, new Map()]));
  const holders = new Map<string, Set<string>>();
  const archived = new Set<string>();
  let sharing = true,
    org = true;
  const reached = new Set<string>();
  const steps: Seen[] = [];
  /** One's row of a document on their list, or with `inArchive` in their archive; null: not there. */
  const row = (id: string, who: Reader, links: boolean, inArchive = false) => {
    const p = perms.get(id)!;
    const own = p.get(who);
    const link = links && holders.get(id)?.has(who) ? p.get("/s") : null;
    // The owner's scratch document is on no list and in no archive of a reader's.
    if (id == SCRATCH) {
      if (own || link) reached.add("a-scratch-document-on-no-readers-list");
      return null;
    }
    if (own ? archived.has(`${id}:${who}`) != inArchive : inArchive || !link) return null;
    const others = links && !link && (holders.get(id)?.size ?? 0) > 0 ? p.get("/s") : null;
    if (own && others && RANK[others] > RANK[own]) reached.add("a-link-someone-else-holds-gives-nothing");
    if (!own) reached.add("listed-by-its-link");
    else if (link && RANK[link] > RANK[own]) reached.add("a-held-link-raises-the-role");
    if (org && p.get("*") && top([own, link]) != top([own, link, p.get("*")])) reached.add("everyones-share-raises-the-role");
    if (!org && p.get("*") && top([own, link]) != top([own, link, p.get("*")]))
      reached.add("anyone-signs-in-everyones-role-counts-for-nothing");
    return `${id}:${top([own, link, org && p.get("*")])}${own ? "" : "+link"}`;
  };
  const lists = (links: boolean, inArchive = false) =>
    Object.fromEntries(
      READERS.map((who) => [who, IDS.map((id) => row(id, who, links, inArchive)).filter((r) => r != null)])
    ) as Seen["list"];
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
        if (perms.get(op.id)!.has(op.to) && op.to != "*") reached.add("unshared-off-the-list");
        perms.get(op.id)!.delete(op.to);
        archived.delete(`${op.id}:${op.to}`);
      }
    } else if (op.t == "link") {
      ok = !(op.role && !sharing);
      const had = [...(holders.get(op.id) ?? [])].some((who) => listedByLink(who, op.id));
      if (ok && !op.role) {
        if (had) reached.add("link-off-off-the-list");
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
    } else if (op.t == "sharing") {
      if (!op.on) {
        if (IDS.some((id) => READERS.some((who) => listedByLink(who, id)))) reached.add("link-sharing-off-off-the-list");
        for (const id of IDS) perms.get(id)!.delete("/s");
        holders.clear();
      }
      sharing = op.on;
    } else if (op.t == "signIn") org = !op.anyone;
    else {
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
    "two-held-links-each-with-its-own-role",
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
            out.push(`${d.id}:${d.role}${d.held ? "+link" : ""}`);
          }
          return out.sort();
        };
        for (const [i, op] of plan.ops.entries()) {
          const ok =
            op.t == "share"
              ? await done(dir.share(alice, op.id, op.to, op.role))
              : op.t == "link"
                ? await done(dir.share(alice, op.id, "/s", op.role, { reset: op.reset }))
                : op.t == "open"
                  ? !!(await dir.openLink({ login: op.who }, (await dir.links.token(op.id)) ?? "no-such-link"))
                  : op.t == "sharing"
                    ? await done(dir.setPublicSharing(admin, op.on))
                    : op.t == "signIn"
                      ? await done(dir.setSignIn(admin, op.anyone ? "anyone" : "people"))
                      : await done(dir.lists.archive(op.id, op.who, op.on));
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
      // Cy's row of D, a viewers' link, says the editor's role of C's link.
      name: "catches-a-role-from-another-documents-link",
      law: LAW,
      history: "each-document-by-its-own-shares-and-link",
      corrupt: says(9, (s) => ({
        ...s,
        list: { ...s.list, cy: ["aaaaaaaa:editor+link", "bbbbbbbb:viewer", "dddddddd:editor+link", "eeeeeeee:editor+link"] },
      })),
    },
    {
      // A document is on Cy's list twice.
      name: "catches-a-document-listed-twice",
      law: LAW,
      history: "each-document-by-its-own-shares-and-link",
      corrupt: says(9, (s) => ({ ...s, list: { ...s.list, cy: [...s.list.cy, "eeeeeeee:viewer+link"] } })),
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
      corrupt: says(2, (s) => ({ ...s, scratch: { ...s.scratch, cy: ["cccccccc:viewer+link"] } })),
    },
    {
      // The link was reset: Bob still has the row.
      name: "catches-a-row-after-the-link-was-reset",
      law: LAW,
      history: "a-held-link-lists-the-document-until-it-goes",
      corrupt: says(3, (s) => ({ ...s, list: { ...s.list, bob: ["aaaaaaaa:viewer+link"] } })),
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
      corrupt: says(1, (s) => ({ ...s, locked: { ...s.locked, bob: ["aaaaaaaa:viewer+link"] } })),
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
