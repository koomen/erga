// The histories of the directory's oracle (dev/oracles/data/directory-laws.ts): what a history is, and the
// toy's answer to one (its steps, and the states it reaches).

import { Schema } from "effect";
import {
  makeToyDir,
  toyClearGroup,
  toyDirAdd,
  toyDirLocate,
  toyDirRemove,
  toyDirRename,
  toyDirRole,
  toyDirShare,
  toyInvitedAs,
  toyJoin,
  toyMayJoin,
  toyMaySignIn,
  toyOrg,
  toySetGroup,
  toySharing,
  toySignIn,
  type ToyDir,
} from "./toy.ts";

const DOC_IDS = ["doc00001", "doc00002", "doc00003"] as const;
const ACTORS = ["alice", "bob", "carol", "dee"] as const;
// The last of each: an address of 52 characters, whose LIKE pattern would be over D1's 50 bytes.
const TITLES = ["Alpha", "Beta", "Admin", "New", "doc00001", "Notes from the long planning meeting about next year"] as const;
// "alpha-2" as an address of its own: the next "Alpha" must see the "<slug>-N" ones too.
const SLUGS = [
  "alpha",
  "alpha-2",
  "beta",
  "custom",
  "admin",
  "new",
  "doc00001",
  "notes-from-the-long-planning-meeting-about-next-year",
] as const;

const DirOpSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("add"),
    id: Schema.Literals(DOC_IDS),
    owner: Schema.Literals(["alice", "bob"]),
    title: Schema.Literals(TITLES),
  }),
  Schema.Struct({
    t: Schema.Literal("rename"),
    id: Schema.Literals(DOC_IDS),
    title: Schema.NullOr(Schema.Literals(TITLES)),
    slug: Schema.Union([Schema.Literal("keep"), Schema.Literal("reset"), Schema.Literals(SLUGS)]),
  }),
  Schema.Struct({ t: Schema.Literal("remove"), id: Schema.Literals(DOC_IDS) }),
  Schema.Struct({
    t: Schema.Literal("locate"),
    owner: Schema.Literals(["alice", "bob"]),
    seg: Schema.Literals([...SLUGS, "alpha-3", "doc00002"]),
  }),
  // Who can sign in: the one rule that is set.
  Schema.Struct({ t: Schema.Literal("signIn"), rule: Schema.Literals(["anyone", "group", "people"]) }),
  Schema.Struct({ t: Schema.Literal("setPublicSharing"), on: Schema.Boolean }),
  // The one group: this one takes the place of the group before it.
  Schema.Struct({
    t: Schema.Literal("group"),
    kind: Schema.Literals(["workspace", "github_org"]),
    value: Schema.Literals(["example.com", "acme"]),
  }),
  // No group: an admin takes the group away.
  Schema.Struct({ t: Schema.Literal("noGroup") }),
  // An admin puts Bob or Carol on the people's list, or takes them off it.
  Schema.Struct({ t: Schema.Literal("list"), who: Schema.Literals(["bob", "carol"]), on: Schema.Boolean }),
  Schema.Struct({
    t: Schema.Literal("share"),
    caller: Schema.Literals(["alice", "bob"]),
    id: Schema.Literals(DOC_IDS),
    // By username, or by email: carol's (her sign-in verified it), dee's (no account yet), eve's (whom only "anyone" lets in).
    // Pat's address is two accounts'; Fay's, a person's an admin added; fox, nobody's username; "-bad", neither.
    target: Schema.Literals([
      "alice",
      "bob",
      "carol",
      "*",
      "carol@example.com",
      "Dee@Example.com",
      "eve@example.net",
      "pat@example.com",
      "fay@example.org",
      "fox",
      "-bad",
    ]),
    role: Schema.NullOr(Schema.Literals(["editor", "commenter", "viewer"])),
    // Alice is an admin: she may let them sign in first (the Share box's offer).
    add: Schema.optionalKey(Schema.Boolean),
  }),
  // Dee's first sign-in, with dee@example.com verified, where she may join. Her Workspace is example.com.
  // (Unverified: her provider gives the address unverified, beside a noreply one: they claim nothing, and match nobody
  // an admin added, unless an earlier sign-in of hers verified it.)
  Schema.Struct({ t: Schema.Literal("join"), verified: Schema.Boolean }),
  // An admin adds Fay or Dee by their Google address, as a user or as an admin (the Access page's Add user and Add admin).
  Schema.Struct({
    t: Schema.Literal("invite"),
    who: Schema.Literals(["fay@example.org", "dee@example.com"]),
    role: Schema.Literals(["user", "admin"]),
  }),
  Schema.Struct({
    t: Schema.Literal("check"),
    who: Schema.NullOr(Schema.Literals(ACTORS)),
    onlyDoc: Schema.NullOr(Schema.Literals(DOC_IDS)),
    id: Schema.Literals(DOC_IDS),
  }),
]);

export const DirHistorySchema = Schema.Struct({
  ops: Schema.Array(DirOpSchema).check(Schema.isMaxLength(14)),
});
export type DirHistory = typeof DirHistorySchema.Type;

/** Why the directory refused a share, as the toy names it (toyDirShare). */
export const whyOf = (message: string) =>
  message.includes("isn't a username or an email")
    ? "invalid"
    : /More than one account .*\([a-z0-9-]+, [a-z0-9-]+\)/.test(message)
      ? "ambiguous"
      : message.includes("There's no user")
        ? "no-user"
        : message.includes("doesn't have access")
          ? "no-access"
          : "other";

export function normalizeRuleVal(kind: "workspace" | "github_org", _val: "example.com" | "acme"): string {
  return kind === "workspace" ? "example.com" : "acme";
}

/** The directory as each history starts: only the listed people sign in, and no group is set. */
function startDir(): ToyDir {
  const d = makeToyDir();
  d.users.set("admin", { admin: true, access: true, groups: [] });
  d.users.set("alice", { admin: true, access: true, groups: [] });
  d.users.set("bob", { admin: false, access: true, groups: [] });
  d.users.set("carol", { admin: false, access: false, groups: ["workspace:example.com", "github_org:acme"] });
  d.emails.set("carol@example.com", "carol");
  d.emails.set("pat@example.com", "");
  return d;
}

/** Whether Carol (in both groups, not listed at the start) and Bob (listed, in no group) may sign in now. */
const mayNow = (d: ToyDir) => ({ carolMay: toyMaySignIn(d, "carol"), bobMay: toyMaySignIn(d, "bob") });

const DEE = { login: "dee", email: "dee@example.com", groups: ["workspace:example.com"] };

/**
 * Someone signed in with no permission of their own on any document (no history shares with them): what a share with
 * everyone gives them is all they have.
 */
export const STRANGER = "zed";

/** How every other invite is made: by the admin's agent. */
export const VIA = "their admin agent";

export function modelDirectory(plan: DirHistory): { steps: unknown[] } {
  const d = startDir();
  const steps: unknown[] = [];
  /** Who added Dee's address, and how (the first to add it, while it waits). */
  let inviter: { by: string; via: string | null } | null = null;
  for (const [i, op] of plan.ops.entries()) {
    const waited = d.invited.has(DEE.email);
    if (op.t === "add") {
      const r = toyDirAdd(d, op.id, op.owner, op.title);
      steps.push({ added: r.added, slug: r.doc.slug, title: r.doc.title });
    } else if (op.t === "rename") {
      const slugArg = op.slug === "keep" ? undefined : op.slug === "reset" ? null : op.slug;
      const r = toyDirRename(d, op.id, op.title ?? undefined, slugArg);
      steps.push(r ? { ok: true, slug: r.slug, title: r.title } : { ok: false });
    } else if (op.t === "remove") {
      toyDirRemove(d, op.id);
      steps.push({ present: d.docs.has(op.id) });
    } else if (op.t === "locate") {
      steps.push({ found: toyDirLocate(d, op.owner, op.seg) });
    } else if (op.t === "signIn") {
      d.signIn = op.rule;
      steps.push({ signIn: toySignIn(d), sharing: toySharing(d), ...mayNow(d) });
    } else if (op.t === "setPublicSharing") {
      d.publicSharing = op.on;
      steps.push({ ok: true, sharing: toySharing(d) });
    } else if (op.t === "group") {
      toySetGroup(d, op.kind, normalizeRuleVal(op.kind, op.value));
      steps.push({ groups: [d.group], ...mayNow(d) });
    } else if (op.t === "noGroup") {
      toyClearGroup(d);
      steps.push({ groups: [], ...mayNow(d) });
    } else if (op.t === "list") {
      d.users.get(op.who)!.access = op.on;
      steps.push({ listed: op.on, ...mayNow(d) });
    } else if (op.t === "share") {
      const r = toyDirShare(d, { login: op.caller }, op.id, op.target, op.role, op.add === true);
      steps.push({
        ok: r === true,
        why: r === true ? null : r,
        everyone: toyDirRole(d, { login: STRANGER }, op.id),
        with: [...(d.perms.get(op.id)?.keys() ?? [])].sort(),
      });
      if (!waited && d.invited.has(DEE.email)) inviter = { by: op.caller, via: null };
    } else if (op.t === "join") {
      const was = d.users.get(DEE.login);
      const joined = toyJoin(d, DEE.login, DEE.email, DEE.groups, op.verified);
      const dee = d.users.get(DEE.login);
      const waits = d.invited.has(DEE.email);
      steps.push({
        joined,
        admin: !!dee?.admin,
        listed: !!dee?.access,
        waits,
        told: !!was && waited && !waits,
        by: was && !was.access && dee?.access ? inviter : null,
      });
    } else if (op.t === "invite") {
      d.invited.set(op.who, op.role);
      if (!waited && op.who == DEE.email) inviter = { by: "admin", via: i % 2 ? VIA : null };
      steps.push({ ok: true });
    } else if (op.t === "check") {
      const who = op.who ? { login: op.who, ...(op.onlyDoc ? { onlyDoc: op.onlyDoc } : {}) } : null;
      steps.push({ role: toyDirRole(d, who, op.id), ...mayNow(d) });
    }
  }
  return { steps };
}

export function dirReaches(plan: DirHistory): Set<string> {
  const r = new Set<string>();
  const d = startDir();
  /** Dee, added as a user, signed in while the group kept her out. */
  let refusedInvite = false;
  /** A change to who can sign in: what it did to Carol and Bob, and what the rule that is now set keeps out. */
  const signInChanged = (change: () => void) => {
    const before = mayNow(d);
    change();
    const after = mayNow(d);
    const carol = d.users.get("carol")!;
    if (!before.carolMay && after.carolMay && toySignIn(d) === "group") r.add("group-rule-admission");
    // Only the rule that is set lets a user in: the list says nothing under the group, and the group nothing under the list.
    if (toySignIn(d) === "group" && d.users.get("bob")!.access && !after.bobMay) r.add("listed-out-under-group");
    if (toySignIn(d) === "people" && d.group !== null && carol.groups.includes(d.group) && !after.carolMay)
      r.add("member-out-under-people");
    return { before, after };
  };

  for (const op of plan.ops) {
    if (op.t === "add") {
      const res = toyDirAdd(d, op.id, op.owner, op.title);
      if (res.added && res.doc.slug.endsWith("-2")) r.add("slug-collision");
    } else if (op.t === "rename") {
      const slugArg = op.slug === "keep" ? undefined : op.slug === "reset" ? null : op.slug;
      const res = toyDirRename(d, op.id, op.title ?? undefined, slugArg);
      if (!res && (op.slug === "admin" || op.slug === "new")) r.add("reserved-rejected");
    } else if (op.t === "remove") {
      toyDirRemove(d, op.id);
    } else if (op.t === "locate") {
      const found = toyDirLocate(d, op.owner, op.seg);
      if (found?.via === "history") r.add("slug-history-redirect");
    } else if (op.t === "signIn") {
      // A share with everyone that someone signed in read by, and reads by no more: anyone may sign in now.
      const read = () => [...d.docs.keys()].some((id) => toyDirRole(d, { login: STRANGER }, id) !== null);
      const before = read();
      signInChanged(() => (d.signIn = op.rule));
      if (before && !read() && !toyOrg(d)) r.add("everyone-gated-by-sign-in");
      if (!before && read() && [...d.perms.values()].some((pm) => pm.has("*"))) r.add("everyone-counts-again");
    } else if (op.t === "setPublicSharing") {
      d.publicSharing = op.on;
    } else if (op.t === "group") {
      const had = d.group;
      signInChanged(() => toySetGroup(d, op.kind, normalizeRuleVal(op.kind, op.value)));
      if (had !== null && had !== d.group) r.add("group-replaced");
    } else if (op.t === "noGroup") {
      const { before, after } = signInChanged(() => toyClearGroup(d));
      // With the group taken away while only its members sign in, no user does.
      if (toySignIn(d) === "group" && before.carolMay && !after.carolMay) r.add("no-group-admits-nobody");
    } else if (op.t === "list") {
      const { before, after } = signInChanged(() => (d.users.get(op.who)!.access = op.on));
      const who = op.who === "bob" ? "bobMay" : "carolMay";
      if (!op.on && before[who] && !after[who]) r.add("unlisted-kept-out");
    } else if (op.t === "invite") {
      d.invited.set(op.who, op.role);
    } else if (op.t === "share") {
      const known = op.target.includes("@") && d.emails.has(op.target.toLowerCase());
      const invitedAdmin = d.invited.get(op.target.toLowerCase()) === "admin";
      const done = toyDirShare(d, { login: op.caller }, op.id, op.target, op.role, op.add === true);
      // Where anyone may sign in there is no "everyone on this server" to share with: the owner is refused.
      if (done === "other" && op.target === "*" && op.role && !toyOrg(d) && d.perms.get(op.id)?.get(op.caller) === "owner")
        r.add("everyone-refused-while-anyone-signs-in");
      if (done === true && op.role && op.target.includes("@")) r.add(known ? "email-to-account" : "email-waits");
      if (done === "ambiguous") r.add("email-ambiguous");
      if (done === true && op.add) r.add("admin-lets-in");
      if (done === true && op.role && op.target == "fay@example.org" && toySignIn(d) === "people") r.add("email-invited");
      // With a group, no list lets someone else in: an admin gets no offer, and can't add them.
      if (done === "no-access" && op.caller === "alice" && toySignIn(d) === "group") r.add("group-offers-no-list");
      // An address an admin added as an admin comes in whatever the rule: a share waits for it under the group too.
      if (done === true && op.role && !known && invitedAdmin && toySignIn(d) === "group" && d.group !== "workspace:example.com")
        r.add("invited-admin-address-waits");
    } else if (op.t === "join") {
      const waited = [...d.perms.values()].some((pm) => pm.has(DEE.email));
      const first = !d.users.has(DEE.login);
      const invitedAs = toyInvitedAs(d, DEE.email, op.verified);
      // What the rule alone would say, with nobody invited.
      const byRule = toyMayJoin({ ...d, invited: new Map() }, DEE.email, DEE.groups, op.verified);
      const listedBefore = d.users.get(DEE.login)?.access;
      const joined = toyJoin(d, DEE.login, DEE.email, DEE.groups, op.verified);
      // An account, added by its address later: the sign-in that verifies the address lists it.
      if (!first && listedBefore === false && d.users.get(DEE.login)?.access) r.add("invite-lists-the-account");
      // The group refuses the account that an admin added as a user: the invite is not taken, and waits on.
      if (!first && invitedAs === "user" && toySignIn(d) === "group" && d.invited.has(DEE.email)) r.add("account-invite-waits-under-group");
      if (joined && waited) r.add(op.verified ? "email-claimed" : "unverified-claims-nothing");
      if (first && joined && invitedAs === "admin" && !byRule) r.add("invited-admin-joins");
      if (first && !joined && invitedAs === "user" && toySignIn(d) === "group") r.add("invited-user-outside-group-stays-out");
      // The sign-in that the group refused took nothing of the invite: it still waits for one that verifies the address.
      if (first && !joined && !op.verified && d.invited.get(DEE.email) === "user" && toySignIn(d) === "people" && refusedInvite)
        r.add("refused-invite-still-waits");
      if (first && !joined && invitedAs === "user" && toySignIn(d) === "group") refusedInvite = true;
    } else if (op.t === "check") {
      const who = op.who ? { login: op.who, ...(op.onlyDoc ? { onlyDoc: op.onlyDoc } : {}) } : null;
      const role = toyDirRole(d, who, op.id);
      if (op.who === "bob" && role === "owner" && d.perms.get(op.id)?.get("bob") === "owner") r.add("user-keeps-doc-role");
      if (op.who && op.onlyDoc && op.onlyDoc !== op.id && role === null && d.docs.has(op.id)) r.add("only-doc-isolated");
    }
  }
  return r;
}

/** The histories made by hand for data.directory-access: each enters the states it names. */
export const DIR_CONSTRUCTED: { name: string; enters: string[]; build: () => DirHistory }[] = [
  {
    name: "slugs-collisions-reserved-and-history",
    enters: ["slug-collision", "slug-history-redirect", "reserved-rejected"],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Alpha" },
        { t: "add", id: "doc00002", owner: "alice", title: "Alpha" },
        { t: "rename", id: "doc00001", title: null, slug: "admin" },
        { t: "rename", id: "doc00001", title: null, slug: "custom" },
        { t: "locate", owner: "alice", seg: "alpha" },
        { t: "locate", owner: "alice", seg: "custom" },
        { t: "locate", owner: "alice", seg: "doc00001" },
        { t: "rename", id: "doc00002", title: null, slug: "alpha" },
        { t: "locate", owner: "alice", seg: "alpha" },
        { t: "remove", id: "doc00001" },
        { t: "locate", owner: "alice", seg: "custom" },
      ],
    }),
  },
  {
    // An address of 52 characters: its "-%" pattern is over the 50 bytes D1 takes (create_document answered 500).
    name: "a-long-title-twice-on-d1",
    enters: ["slug-collision"],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Notes from the long planning meeting about next year" },
        { t: "add", id: "doc00002", owner: "alice", title: "Notes from the long planning meeting about next year" },
        { t: "rename", id: "doc00003", title: null, slug: "notes-from-the-long-planning-meeting-about-next-year" },
        { t: "rename", id: "doc00001", title: null, slug: "notes-from-the-long-planning-meeting-about-next-year" },
        { t: "locate", owner: "alice", seg: "alpha" },
      ],
    }),
  },
  {
    // A third of one title: "alpha" and "alpha-2" are taken, so free() must see the "<slug>-N" ones too (alpha-3).
    name: "a-title-three-times",
    enters: ["slug-collision"],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Alpha" },
        { t: "add", id: "doc00002", owner: "alice", title: "Alpha" },
        { t: "add", id: "doc00003", owner: "alice", title: "Alpha" },
        { t: "locate", owner: "alice", seg: "alpha-2" },
        { t: "locate", owner: "alice", seg: "alpha-3" },
        { t: "rename", id: "doc00001", title: null, slug: "alpha-2" },
      ],
    }),
  },
  {
    name: "everyone-share-group-rules-and-uncapped-roles",
    enters: [
      "everyone-gated-by-sign-in",
      "group-rule-admission",
      "user-keeps-doc-role",
      "only-doc-isolated",
      "group-replaced",
      "listed-out-under-group",
      "member-out-under-people",
    ],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Alpha" },
        { t: "add", id: "doc00002", owner: "bob", title: "Beta" },
        { t: "check", who: "bob", onlyDoc: null, id: "doc00002" },
        { t: "check", who: "alice", onlyDoc: "doc00002", id: "doc00001" },
        // A share with everyone is no link: made while users may not share by link, and the same after they may.
        { t: "share", caller: "alice", id: "doc00001", target: "*", role: "viewer" },
        { t: "check", who: "bob", onlyDoc: null, id: "doc00001" },
        { t: "setPublicSharing", on: true },
        // Carol's Workspace is the group, and she stays out while the listed people sign in; under the group she
        // is in and Bob (listed, in no group) is out.
        { t: "group", kind: "workspace", value: "example.com" },
        { t: "signIn", rule: "group" },
        { t: "share", caller: "alice", id: "doc00001", target: "carol", role: "editor" },
        { t: "check", who: "carol", onlyDoc: null, id: "doc00001" },
        { t: "group", kind: "github_org", value: "acme" },
        // Anyone may sign in: the share with everyone gives Bob nothing now.
        { t: "signIn", rule: "anyone" },
        { t: "check", who: "bob", onlyDoc: null, id: "doc00001" },
      ],
    }),
  },
  {
    // Where anyone may sign in a share with everyone is refused (taking one away is not); one made before counts
    // nothing there and is kept, and counts again under the list and under a group, with the role it has then.
    name: "everyone-share-while-anyone-signs-in",
    enters: ["everyone-refused-while-anyone-signs-in", "everyone-gated-by-sign-in", "everyone-counts-again"],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Alpha" },
        { t: "signIn", rule: "anyone" },
        { t: "share", caller: "alice", id: "doc00001", target: "*", role: "viewer" },
        { t: "signIn", rule: "people" },
        { t: "share", caller: "alice", id: "doc00001", target: "*", role: "editor" },
        { t: "check", who: "bob", onlyDoc: null, id: "doc00001" },
        { t: "signIn", rule: "anyone" },
        { t: "check", who: "bob", onlyDoc: null, id: "doc00001" },
        { t: "share", caller: "alice", id: "doc00001", target: "*", role: "commenter" },
        { t: "signIn", rule: "group" },
        { t: "check", who: "bob", onlyDoc: null, id: "doc00001" },
        { t: "signIn", rule: "anyone" },
        { t: "share", caller: "alice", id: "doc00001", target: "*", role: null },
        { t: "signIn", rule: "people" },
      ],
    }),
  },
  {
    // A person typed an email in the Share box: an account's goes to it; one of nobody here yet waits, where the
    // address may join, until its first sign-in; one whom nothing lets in is refused.
    name: "shares-by-email",
    enters: [
      "email-to-account",
      "email-waits",
      "email-claimed",
      "unverified-claims-nothing",
      "group-rule-admission",
      "group-offers-no-list",
    ],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Alpha" },
        { t: "share", caller: "alice", id: "doc00001", target: "Dee@Example.com", role: "editor" },
        { t: "group", kind: "workspace", value: "example.com" },
        // (Still the listed people who sign in: the group's domain lets no address in.)
        { t: "share", caller: "alice", id: "doc00001", target: "Dee@Example.com", role: "editor" },
        { t: "signIn", rule: "group" },
        { t: "share", caller: "alice", id: "doc00001", target: "carol@example.com", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "Dee@Example.com", role: "editor" },
        { t: "share", caller: "alice", id: "doc00001", target: "eve@example.net", role: "viewer" },
        { t: "check", who: "dee", onlyDoc: null, id: "doc00001" },
        { t: "join", verified: false },
        { t: "check", who: "dee", onlyDoc: null, id: "doc00001" },
        { t: "join", verified: true },
        { t: "check", who: "dee", onlyDoc: null, id: "doc00001" },
        { t: "check", who: "carol", onlyDoc: null, id: "doc00001" },
        { t: "share", caller: "alice", id: "doc00001", target: "carol@example.com", role: null },
      ],
    }),
  },
  {
    // What else a typed name can be: neither a username nor an email, two accounts' address, nobody's username, an
    // address an admin added; a waiting share taken away; and "anyone", which lets every address in.
    name: "shares-by-email-edges",
    enters: ["email-ambiguous", "email-invited", "email-waits"],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Alpha" },
        { t: "share", caller: "alice", id: "doc00001", target: "-bad", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "pat@example.com", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "fox", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "fay@example.org", role: "viewer" },
        { t: "invite", who: "fay@example.org", role: "user" },
        { t: "share", caller: "alice", id: "doc00001", target: "fay@example.org", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "fay@example.org", role: null },
        { t: "share", caller: "alice", id: "doc00001", target: "eve@example.net", role: null },
        { t: "signIn", rule: "anyone" },
        { t: "share", caller: "alice", id: "doc00001", target: "carol@example.com", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "eve@example.net", role: "commenter" },
        { t: "share", caller: "alice", id: "doc00001", target: "fox", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "-bad", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "pat@example.com", role: null },
      ],
    }),
  },
  {
    // Someone who can't sign in: a member is refused; an admin (Alice) is offered to let them in, and does: an
    // account gets access, an address waits for its first sign-in. A username nobody has can't be let in. Taken
    // off the list again, Carol can't sign in.
    name: "an-admin-lets-them-in",
    enters: ["admin-lets-in", "unlisted-kept-out"],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Alpha" },
        { t: "add", id: "doc00002", owner: "bob", title: "Beta" },
        { t: "share", caller: "bob", id: "doc00002", target: "eve@example.net", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "eve@example.net", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "eve@example.net", role: "viewer", add: true },
        { t: "share", caller: "bob", id: "doc00002", target: "eve@example.net", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "carol", role: "editor" },
        { t: "share", caller: "alice", id: "doc00001", target: "carol@example.com", role: "editor", add: true },
        { t: "check", who: "carol", onlyDoc: null, id: "doc00001" },
        { t: "share", caller: "bob", id: "doc00002", target: "carol", role: "viewer" },
        { t: "share", caller: "alice", id: "doc00001", target: "fox", role: "viewer", add: true },
        { t: "share", caller: "bob", id: "doc00002", target: "Dee@Example.com", role: "viewer", add: true },
        { t: "share", caller: "bob", id: "doc00002", target: "fox", role: "viewer", add: true },
        { t: "list", who: "carol", on: false },
      ],
    }),
  },
  {
    // A sign-in that the group refuses takes nothing of the invite: once the listed people are the rule, the address
    // still waits for a sign-in that verifies it (one that doesn't stays out), and that one is listed.
    name: "a-refused-sign-in-leaves-the-invite-waiting",
    enters: ["invited-user-outside-group-stays-out", "refused-invite-still-waits"],
    build: () => ({
      ops: [
        { t: "invite", who: "dee@example.com", role: "user" },
        { t: "group", kind: "github_org", value: "acme" },
        { t: "signIn", rule: "group" },
        { t: "join", verified: true },
        { t: "signIn", rule: "people" },
        { t: "join", verified: false },
        { t: "join", verified: true },
      ],
    }),
  },
  {
    // An account that came in while anyone signs in, then added by its address (by the admin's agent): its next
    // sign-in that verifies the address lists it (one that doesn't changes nothing), and the invite is gone.
    name: "an-invite-lists-the-account-that-verifies-its-address",
    enters: ["invite-lists-the-account"],
    build: () => ({
      ops: [
        { t: "signIn", rule: "anyone" },
        { t: "join", verified: false },
        { t: "signIn", rule: "people" },
        { t: "invite", who: "dee@example.com", role: "user" },
        { t: "join", verified: false },
        { t: "join", verified: true },
        { t: "invite", who: "dee@example.com", role: "admin" },
        { t: "join", verified: true },
      ],
    }),
  },
  {
    // Such an account, added (by the admin, in person) while the group refuses it: the invite waits on, and
    // lists it once the listed people sign in.
    name: "an-invite-waits-while-the-group-refuses-its-account",
    enters: ["account-invite-waits-under-group", "invite-lists-the-account"],
    build: () => ({
      ops: [
        { t: "signIn", rule: "anyone" },
        { t: "join", verified: false },
        { t: "invite", who: "dee@example.com", role: "user" },
        { t: "group", kind: "github_org", value: "acme" },
        { t: "signIn", rule: "group" },
        { t: "join", verified: true },
        { t: "signIn", rule: "people" },
        { t: "join", verified: true },
      ],
    }),
  },
  {
    // A first sign-in comes in by the rule that is set: with the group, someone an admin added as a user stays out
    // while they are outside it (and no share waits for them); added as an admin, they come in (and a share waits).
    name: "first-sign-in-by-the-rule-that-is-set",
    enters: [
      "invited-user-outside-group-stays-out",
      "invited-admin-joins",
      "invited-admin-address-waits",
      "group-offers-no-list",
      "email-claimed",
    ],
    build: () => ({
      ops: [
        { t: "add", id: "doc00001", owner: "alice", title: "Alpha" },
        { t: "invite", who: "dee@example.com", role: "admin" },
        { t: "group", kind: "github_org", value: "acme" },
        { t: "signIn", rule: "group" },
        { t: "join", verified: false },
        { t: "share", caller: "alice", id: "doc00001", target: "Dee@Example.com", role: "viewer" },
        { t: "invite", who: "dee@example.com", role: "user" },
        { t: "share", caller: "alice", id: "doc00001", target: "Dee@Example.com", role: "editor" },
        { t: "join", verified: true },
        { t: "invite", who: "dee@example.com", role: "admin" },
        { t: "join", verified: true },
        { t: "check", who: "dee", onlyDoc: null, id: "doc00001" },
      ],
    }),
  },
  {
    name: "the-group-taken-away-admits-no-user",
    enters: ["group-rule-admission", "no-group-admits-nobody"],
    build: () => ({
      ops: [
        { t: "group", kind: "github_org", value: "acme" },
        { t: "signIn", rule: "group" },
        { t: "check", who: "carol", onlyDoc: null, id: "doc00001" },
        { t: "noGroup" },
      ],
    }),
  },
];
