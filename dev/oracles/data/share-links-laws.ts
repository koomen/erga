// The share link's oracle (server/directory/links.ts, and the directory's rule that reads it: Directory.decide,
// share, openLink): a small model of two documents, their links and who holds each, beside the real directory on an
// in-memory database. A link that gives its role to someone who doesn't hold it now shows a document to the wrong
// person; so does a host that decides with a copy from before a reset.
// Survivors: `if (key == "public_sharing")` -> `if (true)` where a changed setting's links' permissions go
// (directory.ts, `changed`): Links.unshared deletes only the permission of a link that is gone, and none is but after
// that key's own write, so after another key's change it finds nothing.

import { Arbitrary, Schema } from "effect";
import type { Role } from "../../../document/model/access.ts";
import { KeyBox } from "../../../server/directory/api-keys.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { NO_LINK_SHARING, NO_ORGANIZATION, noShare } from "../../../server/directory/model.ts";
import { SETTINGS } from "../../../server/directory/settings.ts";
import { NotAllowed } from "../../../server/directory/users.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const LAW = "DATA.SHARE_LINK_HOLDERS";
const IDS = ["doc00001", "doc00002"] as const;
const GRANTS = ["editor", "commenter", "viewer"] as const;
const RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
type Copy = Map<string, Role>;
const other = (id: string) => IDS.find((i) => i != id)!;

const Op = Schema.Union([
  // The link's role (null: off), by the owner or by Bob, who never owns one; `reset`: a new link in its place.
  Schema.Struct({
    t: Schema.Literal("link"),
    id: Schema.Literals(IDS),
    by: Schema.Literals(["alice", "bob"]),
    role: Schema.NullOr(Schema.Literals(GRANTS)),
    reset: Schema.Boolean,
  }),
  // Someone opens a link: the `link`th made in this history, there now or not; one never made opens nothing.
  Schema.Struct({ t: Schema.Literal("open"), who: Schema.Literals(["alice", "bob", "carol"]), link: Schema.Literals([0, 1, 2, 3]) }),
  // A person's own share, and the share with everyone on the server ("*").
  Schema.Struct({
    t: Schema.Literal("share"),
    id: Schema.Literals(IDS),
    who: Schema.Literals(["bob", "carol", "*"]),
    role: Schema.NullOr(Schema.Literals(GRANTS)),
  }),
  // The admin's switch: whether users may share by link.
  Schema.Struct({ t: Schema.Literal("sharing"), on: Schema.Boolean }),
  // The admin's rule of who signs in: anyone, or the listed people. It says nothing of a link.
  Schema.Struct({ t: Schema.Literal("signIn"), anyone: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("remove"), id: Schema.Literals(IDS) }),
  // A document's host stops hearing of changes (it keeps the copy it has), or reads its permissions afresh.
  Schema.Struct({ t: Schema.Literal("host"), id: Schema.Literals(IDS), hears: Schema.Boolean }),
  // What someone may do with a document: as the directory says, and as its host decides with its copy.
  Schema.Struct({
    t: Schema.Literal("check"),
    who: Schema.Literals(["alice", "bob", "carol", "dee"]),
    id: Schema.Literals(IDS),
    onlyDoc: Schema.NullOr(Schema.Literals(IDS)),
  }),
]);
const History = Schema.Struct({ ops: Schema.Array(Op).check(Schema.isMaxLength(16)) });
type History = typeof History.Type;

/** A trace whose step `i` says `value` instead. */
const says = (i: number, value: unknown) => (trace: readonly Observation[]) =>
  trace.map((o) => (o.checkpoint == `step:${i}` ? { ...o, value } : o));

/** The model: each document's permissions, its link (`n`: which one) and who holds it, and its host's copy. */
function model(plan: History): { steps: unknown[]; reached: Set<string> } {
  let sharing = true;
  // Whether not everyone may sign in: only then is there an "everyone on this server" to share with.
  let org = true;
  const perms = new Map<string, Copy>(IDS.map((id) => [id, new Map<string, Role>([["alice", "owner"]])]));
  const links = new Map<string, { n: number; holders: Set<string> }>();
  const made: { id: string; n: number }[] = [];
  const copies = new Map<string, Copy>(IDS.map((id) => [id, new Map(perms.get(id))]));
  const deaf = new Set<string>();
  const steps: unknown[] = [];
  const reached = new Set<string>();
  let deleted = false;
  const push = (id: string) => void (deaf.has(id) || copies.set(id, new Map(perms.get(id) ?? [])));
  const better = (a: Role | null, b: Role | null) => (a && b ? (RANK[a] >= RANK[b] ? a : b) : (a ?? b));
  /** The role a list of permissions gives: one's own, everyone's while not everyone may sign in, and the link's for who holds it now. */
  const roleBy = (copy: Copy, who: string, id: string) => {
    const mine = better(copy.get(who) ?? null, org ? (copy.get("*") ?? null) : null);
    const link = sharing && links.get(id)?.holders.has(who) ? (copy.get("/s") ?? null) : null;
    return { mine, link, role: better(mine, link) };
  };
  const state = (id: string) => ({
    with: [...(perms.get(id)?.keys() ?? [])].sort(),
    holders: [...(links.get(id)?.holders ?? [])].sort(),
    // (Who holds the other document's link: a change of this one leaves them.)
    beside: [...(links.get(other(id))?.holders ?? [])].sort(),
    count: links.size,
  });
  for (const op of plan.ops) {
    if (op.t == "link") {
      // (An editor by name shares too: who-shares-laws.ts.)
      const sharer = op.by == "alice" || perms.get(op.id)?.get(op.by) == "editor";
      const why = !perms.has(op.id) ? "no-document" : !sharer ? "not-owner" : op.role && !sharing ? "sharing-off" : null;
      const had = links.get(op.id);
      if (why) reached.add(why);
      else if (!op.role) {
        if (had?.holders.size) reached.add("off-drops-holders");
        perms.get(op.id)!.delete("/s");
        links.delete(op.id);
      } else {
        if (!had || op.reset) {
          if (had?.holders.size) reached.add("reset-drops-holders");
          if (had && links.get(other(op.id))?.holders.size) reached.add("reset-leaves-the-other-documents-holders");
          links.set(op.id, { n: made.length, holders: new Set() });
          made.push({ id: op.id, n: made.length });
        }
        perms.get(op.id)!.set("/s", op.role);
      }
      if (!why) push(op.id);
      steps.push({ why, link: links.get(op.id)?.n ?? null, ...state(op.id) });
    } else if (op.t == "open") {
      const m = made[op.link];
      const link = m && links.get(m.id)?.n == m.n ? links.get(m.id)! : null;
      if (m && !link)
        reached.add(perms.has(m.id) ? (deleted ? "on-again-brings-none-back" : "old-link-opens-nothing") : "removed-document-link-gone");
      // The first time someone holds a link, the document's host hears (what was decided of them before holds no more).
      const told = !!link && !link.holders.has(op.who);
      if (link && told) {
        link.holders.add(op.who);
        push(m.id);
      }
      steps.push({ opened: link ? m.id : null, told, ...(m ? state(m.id) : {}) });
    } else if (op.t == "share") {
      const p = perms.get(op.id);
      // A share with everyone is refused while anyone may sign in (taking it away is not), and not by the switch.
      const refused = op.who == "*" && !!op.role && !org;
      if (p && refused) reached.add("everyone-refused-while-anyone-signs-in");
      const ok = !!p && !refused;
      if (ok && op.role) p.set(op.who, op.role);
      else if (ok) p.delete(op.who);
      if (ok) push(op.id);
      steps.push({ ok, ...state(op.id) });
    } else if (op.t == "sharing") {
      sharing = op.on;
      if (!op.on) {
        if (links.size) reached.add("switch-off-deletes-links");
        deleted ||= links.size > 0;
        for (const id of [...links.keys()]) {
          perms.get(id)!.delete("/s");
          links.delete(id);
          push(id);
        }
      }
      steps.push({ sharing, links: links.size, hosts: IDS.map((id) => [...copies.get(id)!.keys()].sort().join()) });
    } else if (op.t == "signIn") {
      org = !op.anyone;
      steps.push({ org });
    } else if (op.t == "remove") {
      perms.delete(op.id);
      links.delete(op.id);
      push(op.id);
      steps.push({ gone: true });
    } else if (op.t == "host") {
      if (op.hears) deaf.delete(op.id);
      else deaf.add(op.id);
      if (op.hears) push(op.id);
      steps.push({ hears: op.hears });
    } else {
      const here = perms.get(op.id);
      const reach = !op.onlyDoc || op.onlyDoc == op.id;
      const at = here && reach ? roleBy(here, op.who, op.id) : null;
      const host = here && reach ? roleBy(copies.get(op.id)!, op.who, op.id).role : null;
      if (at?.link && at.role != at.mine) reached.add("link-gives-its-role");
      if (at?.link && at.mine && at.role == at.mine) reached.add("own-role-stands-over-the-link");
      if (at && here?.has("/s") && sharing && !links.get(op.id)!.holders.has(op.who) && !at.role) {
        reached.add("link-unopened-gives-nothing");
        // Someone else opened this link, or this person opened another document's: neither is theirs to hold.
        if (links.get(op.id)!.holders.size) reached.add("anothers-opening-gives-nothing");
        if ([...links].some(([id, l]) => id != op.id && l.holders.has(op.who))) reached.add("another-documents-link-gives-nothing");
      }
      if (here && !reach && links.get(op.id)?.holders.has(op.who)) reached.add("document-token-holds-no-link");
      // The share with everyone: its role with the links gone by the switch, and nothing while anyone may sign in.
      const all = here?.get("*") ?? null;
      if (at && all && org && !sharing && at.role == all && (here!.get(op.who) ?? null) != all)
        reached.add("everyone-counts-with-link-sharing-off");
      if (at && all && !org && (!at.role || RANK[at.role] < RANK[all])) reached.add("everyone-counts-nothing-while-anyone-signs-in");
      // The host's copy still has the link's role, and the person held the link the copy is of, but not the one now.
      const stale = copies.get(op.id);
      if (
        here &&
        reach &&
        deaf.has(op.id) &&
        stale?.has("/s") &&
        !links.get(op.id)?.holders.has(op.who) &&
        !stale.has(op.who) &&
        op.who != "dee"
      )
        reached.add("deaf-host-gives-no-link-role");
      steps.push({ role: at?.role ?? null, host });
    }
  }
  return { steps, reached };
}

defineOracle<History, History, ReturnType<typeof model>>({
  id: "data.share-links",
  owns: ["server/directory/links.ts"],
  law: {
    id: LAW,
    statement:
      "A document's share link gives its role to exactly those who opened the link that is there now, signed in, while the server lets users share by link, and never lowers a role of their own. A share with everyone on the server is no link: the switch leaves it, and it counts exactly while not everyone may sign in (refused while anyone may, and kept), also by a host's copy. A reset, turning the link off, the admin's switch and the document's removal each take it from all of them at once, also where the document's host decides with a copy from before; an old link opens nothing. Only the owner makes, changes, resets or turns off the link.",
    authority: "server/directory/links.ts & server/directory/directory.ts",
  },
  arbitrary: Arbitrary.schema(History),
  histories: {
    fixedSeeds: [0, 1, 2],
    runs: 60,
    constructed: [
      {
        name: "a-link-gives-its-role-to-who-opened-it",
        enters: [
          "link-gives-its-role",
          "own-role-stands-over-the-link",
          "link-unopened-gives-nothing",
          "document-token-holds-no-link",
          "not-owner",
        ],
        build: () => ({
          ops: [
            { t: "share", id: "doc00001", who: "carol", role: "editor" },
            { t: "share", id: "doc00001", who: "bob", role: "viewer" },
            { t: "link", id: "doc00001", by: "bob", role: "editor", reset: false },
            { t: "link", id: "doc00001", by: "alice", role: "commenter", reset: false },
            { t: "check", who: "dee", id: "doc00001", onlyDoc: null },
            { t: "open", who: "bob", link: 0 },
            { t: "open", who: "carol", link: 0 },
            { t: "open", who: "bob", link: 0 },
            { t: "check", who: "bob", id: "doc00001", onlyDoc: null },
            // His own share goes, and the link's role stays his: a person's share is not the link.
            { t: "share", id: "doc00001", who: "bob", role: null },
            { t: "check", who: "bob", id: "doc00001", onlyDoc: null },
            { t: "check", who: "carol", id: "doc00001", onlyDoc: null },
            { t: "check", who: "bob", id: "doc00002", onlyDoc: null },
            { t: "check", who: "bob", id: "doc00001", onlyDoc: "doc00002" },
            { t: "link", id: "doc00001", by: "alice", role: "editor", reset: false },
            { t: "check", who: "bob", id: "doc00001", onlyDoc: "doc00001" },
          ],
        }),
      },
      {
        name: "a-link-is-held-by-each-person-who-opened-it-and-by-nobody-else",
        enters: [
          "anothers-opening-gives-nothing",
          "another-documents-link-gives-nothing",
          "link-gives-its-role",
          "reset-leaves-the-other-documents-holders",
        ],
        build: () => ({
          ops: [
            { t: "link", id: "doc00001", by: "alice", role: "viewer", reset: false },
            { t: "link", id: "doc00002", by: "alice", role: "editor", reset: false },
            { t: "open", who: "bob", link: 0 },
            // Bob opened it and Carol did not: she has no role, and Bob has none by the other document's link.
            { t: "check", who: "carol", id: "doc00001", onlyDoc: null },
            { t: "check", who: "bob", id: "doc00002", onlyDoc: null },
            { t: "check", who: "bob", id: "doc00001", onlyDoc: null },
            { t: "open", who: "carol", link: 0 },
            { t: "check", who: "carol", id: "doc00001", onlyDoc: null },
            { t: "open", who: "bob", link: 1 },
            { t: "check", who: "bob", id: "doc00002", onlyDoc: null },
            { t: "check", who: "carol", id: "doc00002", onlyDoc: null },
            // The first document's link is reset: whoever holds the second's still does.
            { t: "link", id: "doc00001", by: "alice", role: "viewer", reset: true },
            { t: "check", who: "bob", id: "doc00002", onlyDoc: null },
            { t: "check", who: "bob", id: "doc00001", onlyDoc: null },
          ],
        }),
      },
      {
        name: "a-reset-and-turning-off-take-the-role-from-every-holder",
        enters: ["reset-drops-holders", "old-link-opens-nothing", "off-drops-holders", "deaf-host-gives-no-link-role"],
        build: () => ({
          ops: [
            { t: "link", id: "doc00001", by: "alice", role: "editor", reset: false },
            { t: "open", who: "bob", link: 0 },
            { t: "host", id: "doc00001", hears: false },
            { t: "link", id: "doc00001", by: "alice", role: "editor", reset: true },
            { t: "check", who: "bob", id: "doc00001", onlyDoc: null },
            { t: "open", who: "bob", link: 0 },
            { t: "check", who: "bob", id: "doc00001", onlyDoc: null },
            { t: "open", who: "carol", link: 1 },
            { t: "check", who: "carol", id: "doc00001", onlyDoc: null },
            { t: "link", id: "doc00001", by: "alice", role: null, reset: false },
            { t: "check", who: "carol", id: "doc00001", onlyDoc: null },
            { t: "open", who: "carol", link: 1 },
            { t: "host", id: "doc00001", hears: true },
            { t: "check", who: "carol", id: "doc00001", onlyDoc: null },
          ],
        }),
      },
      {
        name: "the-admins-switch-deletes-every-link",
        enters: ["switch-off-deletes-links", "on-again-brings-none-back", "sharing-off", "removed-document-link-gone", "no-document"],
        build: () => ({
          ops: [
            { t: "link", id: "doc00001", by: "alice", role: "viewer", reset: false },
            { t: "link", id: "doc00002", by: "alice", role: "editor", reset: false },
            { t: "share", id: "doc00002", who: "*", role: "viewer" },
            { t: "open", who: "bob", link: 0 },
            { t: "open", who: "bob", link: 1 },
            { t: "sharing", on: false },
            { t: "check", who: "bob", id: "doc00002", onlyDoc: null },
            // While users may not share by link, the share with everyone stands (Bob views by it) and can be taken
            // away, and no link is made.
            { t: "share", id: "doc00002", who: "*", role: null },
            { t: "link", id: "doc00001", by: "alice", role: "viewer", reset: false },
            { t: "sharing", on: true },
            { t: "open", who: "bob", link: 0 },
            { t: "check", who: "bob", id: "doc00002", onlyDoc: null },
            { t: "link", id: "doc00002", by: "alice", role: "editor", reset: false },
            { t: "remove", id: "doc00002" },
            { t: "open", who: "carol", link: 2 },
            { t: "link", id: "doc00002", by: "alice", role: "editor", reset: false },
          ],
        }),
      },
      {
        // The switch that deletes the link leaves the share with everyone: Dee reads by it. While anyone may sign in it
        // gives nothing (also by a host's copy) and a new one is refused; it is kept, and counts again.
        name: "everyone-follows-who-may-sign-in",
        enters: [
          "everyone-counts-with-link-sharing-off",
          "everyone-counts-nothing-while-anyone-signs-in",
          "everyone-refused-while-anyone-signs-in",
          "switch-off-deletes-links",
        ],
        build: () => ({
          ops: [
            { t: "share", id: "doc00001", who: "*", role: "commenter" },
            { t: "link", id: "doc00001", by: "alice", role: "editor", reset: false },
            { t: "sharing", on: false },
            { t: "check", who: "dee", id: "doc00001", onlyDoc: null },
            { t: "signIn", anyone: true },
            { t: "check", who: "dee", id: "doc00001", onlyDoc: null },
            { t: "share", id: "doc00001", who: "*", role: "editor" },
            // The host hears no more: its copy has the share with everyone.
            { t: "host", id: "doc00001", hears: false },
            { t: "signIn", anyone: false },
            { t: "check", who: "dee", id: "doc00001", onlyDoc: null },
            { t: "signIn", anyone: true },
            { t: "check", who: "dee", id: "doc00001", onlyDoc: null },
            { t: "share", id: "doc00001", who: "*", role: null },
            { t: "host", id: "doc00001", hears: true },
            { t: "signIn", anyone: false },
            { t: "check", who: "dee", id: "doc00001", onlyDoc: null },
          ],
        }),
      },
    ],
  },
  states: [
    "link-gives-its-role",
    "own-role-stands-over-the-link",
    "link-unopened-gives-nothing",
    "anothers-opening-gives-nothing",
    "another-documents-link-gives-nothing",
    "document-token-holds-no-link",
    "not-owner",
    "sharing-off",
    "no-document",
    "reset-drops-holders",
    "reset-leaves-the-other-documents-holders",
    "old-link-opens-nothing",
    "off-drops-holders",
    "deaf-host-gives-no-link-role",
    "switch-off-deletes-links",
    "on-again-brings-none-back",
    "removed-document-link-gone",
    "everyone-counts-with-link-sharing-off",
    "everyone-counts-nothing-while-anyone-signs-in",
    "everyone-refused-while-anyone-signs-in",
  ],
  reached: (plan) => model(plan).reached,
  model: (plan) => model(plan),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, observe) {
        // Each document's host: the copy it was last told, while it hears.
        const copies = new Map<string, { login: string; role: Role }[]>(IDS.map((id) => [id, [{ login: "alice", role: "owner" }]]));
        const deaf = new Set<string>();
        let told = 0;
        const dir = new Directory(memory(), {
          admins: ["admin"],
          local: true,
          defaults: { public_sharing: true },
          credentialSecret: "the-oracle's",
          permissionsChanged: async (id, permissions) => {
            told++;
            if (!deaf.has(id)) copies.set(id, permissions);
          },
        });
        for (const id of IDS) await dir.add({ id, owner: "alice", title: id, created: 1 });
        /** Each link as it was made, in order, with its document; and each document's link now. */
        const made: { token: string; id: string }[] = [];
        const now = new Map<string, string>();
        const state = async (id: string) => ({
          with: (await dir.permissions(id)).map((p) => p.login).sort(),
          holders: await dir.links.holders(id),
          beside: await dir.links.holders(other(id)),
          count: await dir.links.count(),
        });
        for (const [i, op] of plan.ops.entries()) {
          if (op.t == "link") {
            const said = await dir.share({ login: op.by }, op.id, "/s", op.role, { reset: op.reset }).then(
              () => null,
              (e: Error) => e.message
            );
            const why = !said
              ? null
              : said == "There's no such document."
                ? "no-document"
                : said == noShare({ editorsShare: true })
                  ? "not-owner"
                  : said == NO_LINK_SHARING
                    ? "sharing-off"
                    : said;
            const token = await dir.links.token(op.id);
            if (token && made.some((m) => m.token == token) && token != now.get(op.id)) throw new Error("a link came back");
            if (token && token != now.get(op.id)) made.push({ token, id: op.id });
            if (token) now.set(op.id, token);
            else now.delete(op.id);
            observe(`step:${i}`, { why, link: token ? made.findIndex((m) => m.token == token) : null, ...(await state(op.id)) });
          } else if (op.t == "open") {
            const m = made[op.link];
            const before = told;
            const doc = await dir.openLink({ login: op.who }, m?.token ?? "no-such-link");
            observe(`step:${i}`, { opened: doc?.id ?? null, told: told > before, ...(m ? await state(m.id) : {}) });
          } else if (op.t == "share") {
            const said = await dir.share({ login: "alice" }, op.id, op.who, op.role).then(
              () => null,
              (e: Error) => e.message
            );
            // (The only refusal of a document that is there: the share with everyone's.)
            if (said && (await dir.get(op.id)) && said != NO_ORGANIZATION) throw new Error(`a share refused with: ${said}`);
            observe(`step:${i}`, { ok: !said, ...(await state(op.id)) });
          } else if (op.t == "sharing") {
            await dir.setPublicSharing({ login: "admin", admin: true }, op.on);
            const links = (await Promise.all(IDS.map((id) => dir.links.token(id)))).filter(Boolean).length;
            for (const id of IDS) if (!(await dir.links.token(id))) now.delete(id);
            const hosts = IDS.map((id) =>
              copies
                .get(id)!
                .map((p) => p.login)
                .sort()
                .join()
            );
            observe(`step:${i}`, { sharing: await dir.sharing(), links, hosts });
          } else if (op.t == "signIn") {
            await dir.setSignIn({ login: "admin", admin: true }, op.anyone ? "anyone" : "people");
            observe(`step:${i}`, { org: await dir.org() });
          } else if (op.t == "remove") {
            await dir.remove(op.id);
            now.delete(op.id);
            observe(`step:${i}`, { gone: (await dir.get(op.id)) == null });
          } else if (op.t == "host") {
            if (op.hears) deaf.delete(op.id);
            else deaf.add(op.id);
            // (A host that hears again reads its permissions afresh: document/api/permissions.ts.)
            if (op.hears) copies.set(op.id, await dir.permissions(op.id));
            observe(`step:${i}`, { hears: op.hears });
          } else {
            const doc = await dir.get(op.id);
            const who = { login: op.who, ...(op.onlyDoc ? { onlyDoc: op.onlyDoc } : {}) };
            const role = doc ? await dir.access(who, doc) : null;
            const opened = doc ? ((await dir.openAs(who, "alice", doc.slug))?.role ?? null) : null;
            if (opened != role) throw new Error(`openAs says ${opened} where access says ${role}`);
            observe(`step:${i}`, { role, host: doc ? await dir.decide(who, doc, copies.get(op.id)!) : null });
          }
        }
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, observe) {
        for (const [i, step] of model(plan).steps.entries()) observe(`step:${i}`, step);
      },
    },
  ],
  check(_plan, trace, expected) {
    const byKey = new Map(trace.map((o) => [o.checkpoint, o.value]));
    for (let i = 0; i < expected.steps.length; i++) {
      const v = differs(LAW, `step:${i}`, byKey.get(`step:${i}`), expected.steps[i]);
      if (v) return v;
    }
    return pass;
  },
  differential: { against: ["real", "toy"] },
  calibrations: [
    {
      // Bob held the link before its reset: the role is not his after it.
      name: "rejects-a-role-kept-after-the-reset",
      law: LAW,
      history: "a-reset-and-turning-off-take-the-role-from-every-holder",
      corrupt: says(4, { role: "editor", host: null }),
    },
    {
      // The host's copy is from before the reset: it gives Bob nothing by the link either.
      name: "rejects-a-deaf-host-that-gives-the-old-links-role",
      law: LAW,
      history: "a-reset-and-turning-off-take-the-role-from-every-holder",
      corrupt: says(4, { role: null, host: "editor" }),
    },
    {
      // Dee never opened the link: its permission alone gives her nothing.
      name: "rejects-the-links-role-for-someone-who-never-opened-it",
      law: LAW,
      history: "a-link-gives-its-role-to-who-opened-it",
      corrupt: says(4, { role: "commenter", host: "commenter" }),
    },
    {
      // Bob opened the link and Carol did not: his opening gives her nothing.
      name: "rejects-the-links-role-for-someone-beside-who-opened-it",
      law: LAW,
      history: "a-link-is-held-by-each-person-who-opened-it-and-by-nobody-else",
      corrupt: says(3, { role: "viewer", host: "viewer" }),
    },
    {
      // Bob holds the first document's link: the second's gives him nothing until he opens it.
      name: "rejects-a-role-by-another-documents-link",
      law: LAW,
      history: "a-link-is-held-by-each-person-who-opened-it-and-by-nobody-else",
      corrupt: says(4, { role: "editor", host: "editor" }),
    },
    {
      name: "rejects-a-share-with-everyone-lost-with-the-admins-switch",
      law: LAW,
      history: "everyone-follows-who-may-sign-in",
      corrupt: says(3, { role: null, host: null }),
    },
    {
      name: "rejects-a-share-with-everyone-that-counts-while-anyone-signs-in",
      law: LAW,
      history: "everyone-follows-who-may-sign-in",
      corrupt: says(5, { role: "commenter", host: "commenter" }),
    },
    {
      name: "rejects-a-share-with-everyone-made-while-anyone-signs-in",
      law: LAW,
      history: "everyone-follows-who-may-sign-in",
      corrupt: says(6, { ok: true, with: ["*", "alice"], holders: [], beside: [], count: 0 }),
    },
    {
      // It was kept while anyone signed in: under the list again Dee reads by it, by the host's copy too.
      name: "rejects-a-share-with-everyone-lost-while-anyone-signed-in",
      law: LAW,
      history: "everyone-follows-who-may-sign-in",
      corrupt: says(9, { role: null, host: null }),
    },
    {
      // The host's copy has the share with everyone: anyone may sign in now, and it gives nothing.
      name: "rejects-a-host-that-counts-everyone-while-anyone-signs-in",
      law: LAW,
      history: "everyone-follows-who-may-sign-in",
      corrupt: says(11, { role: null, host: "commenter" }),
    },
    {
      // The admin turned sharing by link off and on again: the link from before opens nothing.
      name: "rejects-a-deleted-link-that-opens-after-the-switch",
      law: LAW,
      history: "the-admins-switch-deletes-every-link",
      corrupt: says(10, { opened: "doc00001", told: true, with: ["alice"], holders: ["bob"] }),
    },
  ],
});

// ============================================================================
// What the database keeps of a link, and the servers that keep none
// ============================================================================

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`share link: ${msg}`);
}

const KEEPING = ["sealed", "no-key", "fixed-off", "switched", "one-batch", "signed-out", "owner-and-roles"] as const;
const ADMIN = { login: "admin", admin: true };

async function keeping(kind: (typeof KEEPING)[number]): Promise<void> {
  const sql = memory();
  const ADA = { login: "ada" };
  const told: string[] = [];
  const dir = new Directory(sql, {
    admins: ["admin"],
    local: true,
    defaults: { public_sharing: true },
    credentialSecret: "a-secret",
    permissionsChanged: async (id) => void told.push(id),
  });
  for (const id of ["aaaaaaaa", "bbbbbbbb"]) await dir.add({ id, owner: "ada", title: id, created: 1 });
  const doc = (await dir.get("aaaaaaaa"))!;
  const rows = () => sql.all<{ doc_id: string; hash: string; iv: string; data: string }>("SELECT * FROM share_links ORDER BY doc_id");
  if (kind == "sealed") {
    await dir.share(ADA, "aaaaaaaa", "/s", "viewer");
    await dir.share(ADA, "bbbbbbbb", "/s", "viewer");
    const [t, u] = [(await dir.links.token("aaaaaaaa"))!, (await dir.links.token("bbbbbbbb"))!];
    // 32 random bytes, base64url, another for each link: nothing of the owner or the title.
    assert(/^[A-Za-z0-9_-]{43}$/.test(t) && /^[A-Za-z0-9_-]{43}$/.test(u) && t != u, "a token is 32 random bytes of its own");
    await dir.openLink({ login: "bo" }, t);
    // No table has a token, the changelog and the visits neither: the hash finds the document, and is the token's SHA-256.
    for (const { name } of await sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'"))
      assert(!JSON.stringify(await sql.all(`SELECT * FROM ${name}`)).includes(t), `${name} keeps the token`);
    const [row, other] = await rows();
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))];
    assert(row.hash == sha.map((b) => b.toString(16).padStart(2, "0")).join(""), "the hash is the token's SHA-256");
    // Sealed for this use and this document: the server's key for another use opens nothing, nor another server's
    // key, nor one document's row as another's.
    assert((await new KeyBox("a-secret", "erga-share-links").open("aaaaaaaa", row)) == t, "the server's key opens it");
    assert((await new KeyBox("a-secret", "erga-credentials").open("aaaaaaaa", row)) == null, "another use's key opens nothing");
    assert(
      (await new Directory(sql, { credentialSecret: "another" }).links.token("aaaaaaaa")) == null,
      "another server's key opens nothing"
    );
    await sql.run("UPDATE share_links SET iv = ?1, data = ?2 WHERE doc_id = 'aaaaaaaa'", other.iv, other.data);
    assert((await dir.links.token("aaaaaaaa")) == null, "one document's row opens nothing as another's");
    // A deleted document takes its link and its visits with it.
    await dir.remove("aaaaaaaa");
    assert((await rows()).length == 1 && (await sql.all("SELECT * FROM link_visits")).length == 0, "a deleted document's link is gone");
  } else if (kind == "no-key") {
    await dir.share(ADA, "aaaaaaaa", "/s", "viewer");
    const t = await dir.links.token("aaaaaaaa");
    // A server with no key reads none (and says so with null), and keeps none: it says why, and changes nothing.
    const bare = new Directory(sql, { local: true, defaults: { public_sharing: true } });
    assert((await bare.links.token("aaaaaaaa")) === null && (await bare.links.token("bbbbbbbb")) === null, "no key reads no link");
    for (const [id, reset] of [
      ["bbbbbbbb", false],
      ["aaaaaaaa", true],
    ] as const) {
      const said = await bare.share(ADA, id, "/s", "editor", { reset }).then(
        () => null,
        (e) => e
      );
      assert(
        said instanceof NotAllowed &&
          said.message == "This server has no SECRETS_KEY to keep a share link with: bun deploy/setup.ts makes it.",
        `no key makes no link: ${said}`
      );
    }
    assert((await dir.links.token("aaaaaaaa")) == t && (await dir.role("aaaaaaaa", "/s")) == "viewer", "the refused reset changed nothing");
    assert((await dir.role("bbbbbbbb", "/s")) == null && (await rows()).length == 1, "the refused link made nothing");
  } else if (kind == "fixed-off") {
    // Where the deploy fixes sharing by link off, no switch deleted the links: one made before gives nothing, by the
    // directory's own read or by a host's copy.
    await dir.share(ADA, "aaaaaaaa", "/s", "editor");
    await dir.openLink({ login: "bo" }, (await dir.links.token("aaaaaaaa"))!);
    assert((await dir.access({ login: "bo" }, doc)) == "editor", "bo holds the link");
    const fixed = new Directory(sql, { locked: { public_sharing: false }, credentialSecret: "a-secret" });
    assert((await fixed.access({ login: "bo" }, doc)) == null, "fixed off: the link gives nothing");
    assert((await fixed.decide({ login: "bo" }, doc, [{ login: "/s", role: "editor" }])) == null, "fixed off: nor by a host's copy");
    assert((await fixed.openAs({ login: "bo" }, "ada", doc.slug))?.role == null, "fixed off: nor by the address");
    // While it is fixed off the link opens for nobody, and nobody comes to hold it.
    assert((await fixed.openLink({ login: "cy" }, (await dir.links.token("aaaaaaaa"))!)) == null, "fixed off: the link opens nothing");
    assert((await dir.links.holders("aaaaaaaa")).join() == "bo", "fixed off: nobody comes to hold it");
    // The lock gone, with no switch between: who held it before holds it, and who tried it meanwhile does not.
    const free = new Directory(sql, { local: true, defaults: { public_sharing: true }, credentialSecret: "a-secret" });
    assert((await free.access({ login: "bo" }, doc)) == "editor" && (await free.access({ login: "cy" }, doc)) == null, "the lock gone");
  } else if (kind == "switched") {
    // The admin's switch, with a second isolate that remembers the setting from before it.
    await dir.share(ADA, "aaaaaaaa", "/s", "editor");
    const t = (await dir.links.token("aaaaaaaa"))!;
    await dir.openLink({ login: "bo" }, t);
    const [link] = await rows();
    // The same value again is no switch: the link, its permission and its holder stay.
    await dir.setPublicSharing(ADMIN, true);
    assert((await dir.links.token("aaaaaaaa")) == t && (await dir.access({ login: "bo" }, doc)) == "editor", "on while on keeps the link");
    // Nor is another setting's change one: only the switch of sharing by link deletes links, as its own words say.
    await dir.config.set(ADMIN, "feedback", false);
    assert(
      (await dir.links.token("aaaaaaaa")) == t && (await dir.links.holders("aaaaaaaa")).join() == "bo",
      "another setting keeps the link"
    );
    assert(SETTINGS.public_sharing.values?.includes("Every share link is deleted at each change of this setting"), "the setting says so");
    const other = new Directory(sql, { admins: ["admin"], local: true, defaults: { public_sharing: true }, credentialSecret: "a-secret" });
    assert(await other.sharing(), "the other isolate remembers that users may share by link");
    await dir.setPublicSharing(ADMIN, false);
    assert(
      (await rows()).length == 0 && (await dir.role("aaaaaaaa", "/s")) == null && told.includes("aaaaaaaa"),
      "the off deletes the link"
    );
    // The other isolate reads the setting fresh where it would share by link, and where a link opens.
    const refusal = (e: unknown) => (e instanceof NotAllowed ? e.message : `${e}`);
    assert(
      (await other.share(ADA, "bbbbbbbb", "/s", "viewer").then(() => null, refusal)) == NO_LINK_SHARING,
      "after the off, another isolate's share by link is refused"
    );
    assert((await rows()).length == 0 && (await other.role("bbbbbbbb", "/s")) == null, "and makes nothing");
    // The share with everyone is no link: made now, and no switch takes it away. Who may sign in decides it, read fresh
    // too: an isolate that remembers the listed people makes none once anyone may.
    await other.share(ADA, "bbbbbbbb", "*", "viewer");
    assert(await other.org(), "the other isolate remembers that not everyone may sign in");
    await dir.setSignIn(ADMIN, "anyone");
    assert(
      (await other.share(ADA, "bbbbbbbb", "*", "editor").then(() => null, refusal)) == NO_ORGANIZATION &&
        (await other.share(ADA, "aaaaaaaa", "*", "viewer").then(() => null, refusal)) == NO_ORGANIZATION,
      "once anyone may sign in, another isolate's share with everyone is refused"
    );
    assert((await dir.role("bbbbbbbb", "*")) == "viewer" && (await dir.role("aaaaaaaa", "*")) == null, "and changes nothing");
    await dir.setSignIn(ADMIN, "people");
    // A link that a write left behind the off all the same (put back by hand, with its holder and its permission):
    // while off it opens nothing and nobody comes to hold it, and the on deletes it as the off does.
    await sql.run("INSERT INTO share_links (doc_id, hash, iv, data) VALUES (?1, ?2, ?3, ?4)", link.doc_id, link.hash, link.iv, link.data);
    await sql.run("INSERT INTO link_visits (doc_id, login, opened) VALUES ('aaaaaaaa', 'bo', 1)");
    await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('aaaaaaaa', '/s', 'editor', 1)");
    assert(
      (await other.openLink({ login: "cy" }, t)) == null && (await dir.links.holders("aaaaaaaa")).join() == "bo",
      "off: it opens nothing"
    );
    assert((await dir.access({ login: "bo" }, doc)) == null, "off: it gives nothing");
    told.length = 0;
    await dir.setPublicSharing(ADMIN, true);
    assert((await rows()).length == 0 && (await sql.all("SELECT * FROM link_visits")).length == 0, "the on deletes what is left");
    assert((await dir.role("aaaaaaaa", "/s")) == null && told.join() == "aaaaaaaa", "with its permission, and its host hears");
    assert((await dir.role("bbbbbbbb", "*")) == "viewer", "the on leaves the share with everyone, as the off did");
    assert(
      (await dir.openLink({ login: "bo" }, t)) == null && (await dir.access({ login: "bo" }, doc)) == null,
      "on again brings none back"
    );
  } else if (kind == "one-batch") {
    // The links go in the batch that writes the switch: a database that fails the delete fails the switch, and a host
    // that can't be told changes nothing of it.
    await dir.share(ADA, "aaaaaaaa", "/s", "editor");
    await dir.openLink({ login: "bo" }, (await dir.links.token("aaaaaaaa"))!);
    const failing = Object.assign(Object.create(sql), {
      batch: async (statements: Parameters<typeof sql.batch>[0]) => {
        if (statements.some(([q]) => q == "DELETE FROM share_links")) throw new Error("the database is down");
        return sql.batch(statements);
      },
    });
    const down = new Directory(failing, {
      admins: ["admin"],
      local: true,
      defaults: { public_sharing: true },
      credentialSecret: "a-secret",
    });
    const said = await down.setPublicSharing(ADMIN, false).then(
      () => null,
      (e: Error) => e.message
    );
    assert(said == "the database is down" && (await dir.sharing({ fresh: true })), "a failed delete fails the switch");
    const deaf = new Directory(sql, {
      admins: ["admin"],
      local: true,
      defaults: { public_sharing: true },
      credentialSecret: "a-secret",
      permissionsChanged: async () => {
        throw new Error("no host answers");
      },
    });
    assert((await deaf.setPublicSharing(ADMIN, false)) === false, "a host that can't be told does not fail the switch");
    assert((await rows()).length == 0 && (await sql.all("SELECT * FROM link_visits")).length == 0, "and the links are gone");
    assert((await dir.access({ login: "bo" }, doc)) == null, "and give nothing");
  } else if (kind == "signed-out") {
    // Reading by a link with no sign-in is the admins' own switch: off as a server starts, set only while users may
    // share by link, and off again in the write of each switch of that (so no on of it brings signed-out reading back).
    const stored = () => dir.config.stored("signed_out_links");
    const set = (on: boolean, by = ADMIN, d = dir) => d.config.set(by, "signed_out_links", on).then((e) => e.value);
    const refused = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: Error) => e.message
      );
    assert(!(await dir.signedOutLinks()) && SETTINGS.signed_out_links.default === false, "a server starts with it off");
    assert((await refused(set(true, { ...ADA, admin: false }))) != null && (await stored()) == null, "only an admin sets it");
    assert((await set(true)) === true && (await dir.signedOutLinks()), "an admin turns it on");
    const other = new Directory(sql, { admins: ["admin"], local: true, defaults: { public_sharing: true }, credentialSecret: "a-secret" });
    assert(await other.signedOutLinks(), "another isolate reads it");
    // With single sign-on the gate stops everyone who isn't signed in: it is off, whatever the row says.
    const sso = new Directory(sql, {
      admins: ["admin"],
      providers: ["sso"],
      defaults: { public_sharing: true },
      credentialSecret: "a-secret",
    });
    assert((await sso.sharing()) && !(await sso.signedOutLinks({ fresh: true })), "single sign-on: off, whatever is stored");
    // Where the deploy fixes sharing by link off it counts nothing; the lock gone, with no switch between, it is back.
    const fixed = new Directory(sql, { locked: { public_sharing: false }, credentialSecret: "a-secret" });
    assert(!(await fixed.signedOutLinks()) && (await stored()) == "true", "fixed off: it counts nothing");
    // The same value again, or another setting's change, is no switch.
    await dir.setPublicSharing(ADMIN, true);
    await dir.config.set(ADMIN, "feedback", false);
    assert(await dir.signedOutLinks({ fresh: true }), "no switch keeps it");
    // The off of sharing by link turns it off in the same write, and the version says so.
    await dir.setPublicSharing(ADMIN, false);
    assert((await stored()) == null && !(await dir.signedOutLinks()), "the off of sharing by link turns it off");
    const [version] = (await dir.config.history(ADMIN, { limit: 1 })).versions;
    assert(
      JSON.stringify(version.changes) ==
        '[{"key":"public_sharing","from":true,"to":false},{"key":"signed_out_links","from":true,"to":false,"reset":true}]',
      `one version says both: ${JSON.stringify(version.changes)}`
    );
    assert(!(await other.signedOutLinks({ fresh: true })), "the other isolate, asked afresh, has it off");
    // While users may not share by link it can't be turned on (off is no change), and nothing is stored.
    assert(
      (await refused(set(true))) == "signed_out_links is set only while public_sharing is true." && (await stored()) == null,
      "off: it can't be turned on"
    );
    assert((await set(false)) === false, "off: turning it off is fine");
    // A row that a write left behind the off all the same counts nothing, and the on deletes it as the off does.
    await sql.run("INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('signed_out_links', 'true', 1, 'admin')");
    assert(!(await dir.signedOutLinks({ fresh: true })), "off: a row left behind counts nothing");
    await dir.setPublicSharing(ADMIN, true);
    assert((await stored()) == null && !(await dir.signedOutLinks({ fresh: true })), "on again brings it back for nobody");
    // Sharing by link turned off in another isolate: this one, which remembers it on, asks the database before it sets
    // the switch; and an off with no row of the switch writes a version of the one change.
    await other.setPublicSharing(ADMIN, false);
    assert((await refused(set(true))) == "signed_out_links is set only while public_sharing is true.", "off elsewhere: refused here");
    const [alone] = (await dir.config.history(ADMIN, { limit: 1 })).versions;
    assert(
      JSON.stringify(alone.changes) == '[{"key":"public_sharing","from":true,"to":false}]',
      `one change: ${JSON.stringify(alone.changes)}`
    );
    await other.setPublicSharing(ADMIN, true);
    // The row goes in the batch that writes the switch: a database that fails its delete fails the switch.
    await set(true);
    const failing = Object.assign(Object.create(sql), {
      batch: async (statements: Parameters<typeof sql.batch>[0]) => {
        if (statements.some(([q, k]) => q.startsWith("DELETE FROM server_config") && k == "signed_out_links"))
          throw new Error("the database is down");
        return sql.batch(statements);
      },
    });
    const down = new Directory(failing, {
      admins: ["admin"],
      local: true,
      defaults: { public_sharing: true },
      credentialSecret: "a-secret",
    });
    assert(
      (await refused(down.setPublicSharing(ADMIN, false))) == "the database is down" && (await dir.sharing({ fresh: true })),
      "a failed delete fails the switch"
    );
    // The link a browser opened signed out is its document's alone: named with another document it opens nothing, and
    // nobody holds either by it.
    await dir.share(ADA, "aaaaaaaa", "/s", "viewer");
    const held = (await dir.links.find((await dir.links.token("aaaaaaaa"))!))!;
    assert((await dir.links.open({ ...held, doc: "bbbbbbbb" }, "bo")) == null, "another document's name opens nothing");
    assert((await dir.links.holders("aaaaaaaa")).length + (await dir.links.holders("bbbbbbbb")).length == 0, "and nobody holds it");
    assert((await dir.links.open(held, "bo"))?.id == "aaaaaaaa" && (await dir.links.holders("aaaaaaaa")).join() == "bo", "its own opens");
  } else {
    // A role is one of the three; the owner's own permission is not the link's to give; and each refusal makes nothing.
    for (const role of ["owner", "admin", ""])
      assert(
        (await dir.share(ADA, "aaaaaaaa", "/s", role as "editor").then(
          () => null,
          (e) => e
        )) instanceof NotAllowed,
        `the role "${role}" is refused`
      );
    assert((await rows()).length == 0 && (await dir.role("aaaaaaaa", "/s")) == null, "a refused role makes no link");
    // The links' address, /s, is no document's: no address can be "s" (so a name under /s is a link or nothing).
    const named = await dir.rename("bbbbbbbb", { slug: "s" }, null).then(
      () => null,
      (e: Error) => e.message
    );
    assert(named == '"s" is reserved: pick another address.', `a document takes the address "s": ${named}`);
    // The link is no person: no request for access is answered by it, and no list hears of it as someone's.
    await dir.requests.ask("aaaaaaaa", "bo");
    told.length = 0;
    await dir.share(ADA, "aaaaaaaa", "/s", "viewer");
    assert((await dir.requests.state("aaaaaaaa", "bo")) == "asked", "the link answers no request");
    assert(told.join() == "aaaaaaaa", "the host hears of the link once");
  }
}

defineOracle<(typeof KEEPING)[number]>({
  id: "data.share-link-keeping",
  owns: ["server/directory/links.ts"],
  law: {
    id: "DATA.SHARE_LINK_KEEPING",
    statement:
      "The database keeps no share link's token: its SHA-256, which finds the document, and the token sealed under the server's key for this use and this document. A server with no key keeps no link and says why; where the deploy fixes sharing by link off, a link made before gives nothing; a refused link makes nothing. Reading by a link signed out is set only while users may share by link, never with single sign-on, and is off again in the write of each switch of sharing by link.",
    authority: "server/directory/links.ts & server/directory/directory.ts",
  },
  histories: { enumerated: KEEPING.map((h) => ({ name: h, history: h })) },
  states: [...KEEPING],
  model: () => ({ ok: true as const }),
  reached: (c) => new Set([c]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        await keeping(c);
        observe("res", { ok: true as const });
      },
    },
  ],
  check: (_c, trace, expected) => differs("DATA.SHARE_LINK_KEEPING", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-a-failed-keeping-check",
      law: "DATA.SHARE_LINK_KEEPING",
      history: "sealed",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false } })),
    },
  ],
  determinism: true,
});
