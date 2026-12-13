// The share link's oracle (server/directory/links.ts, and the directory's rule that reads it: Directory.decide,
// share, openLink): a small model of two documents, their links and who holds each, beside the real directory on an
// in-memory database. A link that gives its role to someone who doesn't hold it now shows a document to the wrong
// person; so does a host that decides with a copy from before a reset.
// Survivors: `if (key == "public_sharing")` -> `if (true)` where a changed setting's links' permissions go
// (directory.ts, `changed`): Links.unshared deletes only the permission of a link that is gone, and none is but after
// that key's own write, so after another key's change it finds nothing.

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import type { Role } from "../../../document/model/access.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { NO_LINK_SHARING, NO_ORGANIZATION, noShare } from "../../../server/directory/model.ts";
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
      // (An editor by name shares too: ops-flags-laws.ts.)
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
            const said = await Effect.runPromise(dir.share({ login: op.by }, op.id, "/s", op.role, { reset: op.reset })).then(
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
            const said = await Effect.runPromise(dir.share({ login: "alice" }, op.id, op.who, op.role)).then(
              () => null,
              (e: Error) => e.message
            );
            // (The only refusal of a document that is there: the share with everyone's.)
            if (said && (await dir.get(op.id)) && said != NO_ORGANIZATION) throw new Error(`a share refused with: ${said}`);
            observe(`step:${i}`, { ok: !said, ...(await state(op.id)) });
          } else if (op.t == "sharing") {
            await Effect.runPromise(dir.setPublicSharing({ login: "admin", admin: true }, op.on));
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
            await Effect.runPromise(dir.setSignIn({ login: "admin", admin: true }, op.anyone ? "anyone" : "people"));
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
