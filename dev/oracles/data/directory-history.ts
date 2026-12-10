// The histories of the directory's oracle (dev/oracles/data/data-directory.oracle.test.ts): what a history is, and the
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
    : message.includes("More than one account")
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
        isPublic: toySharing(d) && (d.perms.get(op.id)?.has("*") ?? false),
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
      signInChanged(() => (d.signIn = op.rule));
    } else if (op.t === "setPublicSharing") {
      const wasSharing = toySharing(d);
      d.publicSharing = op.on;
      if (wasSharing && !toySharing(d)) r.add("public-link-gated");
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
