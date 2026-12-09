// The histories of the directory's oracle (dev/oracles/data/data-directory.oracle.test.ts): what a history is, and the
// toy's answer to one (its steps, and the states it reaches).

import { Schema } from "effect";
import {
  makeToyDir,
  toyDirAdd,
  toyDirLocate,
  toyDirRemove,
  toyDirRename,
  toyDirRole,
  toyDirShare,
  toyJoin,
  toyMaySignIn,
  toySetRule,
  toySharing,
} from "./toy.ts";

const DOC_IDS = ["doc00001", "doc00002", "doc00003"] as const;
const ACTORS = ["alice", "bob", "carol", "dee"] as const;
const TITLES = ["Alpha", "Beta", "Admin", "New", "doc00001"] as const;
const SLUGS = ["alpha", "beta", "custom", "admin", "new", "doc00001"] as const;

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
    seg: Schema.Literals([...SLUGS, "alpha-2", "doc00002"]),
  }),
  Schema.Struct({ t: Schema.Literal("setAnyoneSignIn"), on: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("setPublicSharing"), on: Schema.Boolean }),
  Schema.Struct({
    t: Schema.Literal("rule"),
    op: Schema.Literals(["add", "remove"]),
    kind: Schema.Literals(["workspace", "github_org"]),
    value: Schema.Literals(["example.com", "acme"]),
  }),
  // The re-check of sign-ins (off, or every 8 hours), and how many hours ago Carol's provider last answered (0: no
  // time is kept, which is as an old answer).
  Schema.Struct({ t: Schema.Literal("checked"), hours: Schema.Literals([0, 8]), ago: Schema.Literals([0, 1, 8, 9]) }),
  Schema.Struct({
    t: Schema.Literal("share"),
    caller: Schema.Literals(["alice", "bob"]),
    id: Schema.Literals(DOC_IDS),
    // By username, or by email: carol's (her sign-in verified it), dee's (no account yet), eve's (whom no rule lets in).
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
  // Dee's first sign-in, with dee@example.com verified, where she may join.
  // (Unverified: her provider gives the address unverified, beside a noreply one: they claim nothing.)
  Schema.Struct({ t: Schema.Literal("join"), verified: Schema.Boolean }),
  // An admin adds Fay by her Google address (the Access page's Add user).
  Schema.Struct({ t: Schema.Literal("invite") }),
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

export function modelDirectory(plan: DirHistory): { steps: unknown[] } {
  const d = makeToyDir();
  d.users.set("admin", { admin: true, access: true, groups: [] });
  d.users.set("alice", { admin: true, access: true, groups: [] });
  d.users.set("bob", { admin: false, access: true, groups: [] });
  d.users.set("carol", { admin: false, access: false, groups: ["workspace:example.com", "github_org:acme"] });
  d.emails.set("carol@example.com", "carol");
  d.emails.set("pat@example.com", "");

  const steps: unknown[] = [];
  for (const op of plan.ops) {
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
    } else if (op.t === "setAnyoneSignIn") {
      d.anyoneSignIn = op.on;
      steps.push({ anyoneSignIn: d.anyoneSignIn, sharing: toySharing(d), carolMay: toyMaySignIn(d, "carol") });
    } else if (op.t === "setPublicSharing") {
      d.publicSharing = op.on;
      steps.push({ ok: true, sharing: toySharing(d) });
    } else if (op.t === "rule") {
      const val = normalizeRuleVal(op.kind, op.value);
      const key = `${op.kind}:${val}`;
      if (op.op === "add") {
        toySetRule(d, op.kind, val, true);
        steps.push({ ok: true, carolMay: toyMaySignIn(d, "carol") });
      } else if (!d.rules.has(key)) {
        steps.push({ ok: false, carolMay: toyMaySignIn(d, "carol") });
      } else {
        toySetRule(d, op.kind, val, false);
        steps.push({ ok: true, carolMay: toyMaySignIn(d, "carol") });
      }
    } else if (op.t === "checked") {
      d.oldGroups = op.hours > 0 && (!op.ago || op.ago >= op.hours);
      steps.push({ ok: true, carolMay: toyMaySignIn(d, "carol") });
    } else if (op.t === "share") {
      const r = toyDirShare(d, { login: op.caller }, op.id, op.target, op.role, op.add === true);
      steps.push({
        ok: r === true,
        why: r === true ? null : r,
        isPublic: toySharing(d) && (d.perms.get(op.id)?.has("*") ?? false),
        with: [...(d.perms.get(op.id)?.keys() ?? [])].sort(),
      });
    } else if (op.t === "join") {
      steps.push({ joined: toyJoin(d, "dee", "dee@example.com", ["workspace:example.com"], op.verified) });
    } else if (op.t === "invite") {
      d.invited.add("fay@example.org");
      steps.push({ ok: true });
    } else if (op.t === "check") {
      const who = op.who ? { login: op.who, ...(op.onlyDoc ? { onlyDoc: op.onlyDoc } : {}) } : null;
      steps.push({
        role: toyDirRole(d, who, op.id),
        carolMay: toyMaySignIn(d, "carol"),
      });
    }
  }
  return { steps };
}

export function dirReaches(plan: DirHistory): Set<string> {
  const r = new Set<string>();
  const d = makeToyDir();
  d.users.set("admin", { admin: true, access: true, groups: [] });
  d.users.set("alice", { admin: true, access: true, groups: [] });
  d.users.set("bob", { admin: false, access: true, groups: [] });
  d.users.set("carol", { admin: false, access: false, groups: ["workspace:example.com", "github_org:acme"] });
  d.emails.set("carol@example.com", "carol");
  d.emails.set("pat@example.com", "");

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
    } else if (op.t === "setAnyoneSignIn") {
      d.anyoneSignIn = op.on;
    } else if (op.t === "setPublicSharing") {
      const wasSharing = toySharing(d);
      d.publicSharing = op.on;
      if (wasSharing && !toySharing(d)) r.add("public-link-gated");
    } else if (op.t === "rule") {
      const val = normalizeRuleVal(op.kind, op.value);
      const key = `${op.kind}:${val}`;
      const before = toyMaySignIn(d, "carol");
      if (op.op === "add") toySetRule(d, op.kind, val, true);
      else if (op.op === "remove" && d.rules.has(key)) toySetRule(d, op.kind, val, false);
      if (!before && toyMaySignIn(d, "carol")) r.add("group-rule-admission");
      if (op.op === "remove") r.add("rule-crud-validation");
    } else if (op.t === "checked") {
      const before = toyMaySignIn(d, "carol");
      d.oldGroups = op.hours > 0 && (!op.ago || op.ago >= op.hours);
      if (before && !toyMaySignIn(d, "carol")) r.add("old-groups-admit-nobody");
    } else if (op.t === "invite") {
      d.invited.add("fay@example.org");
    } else if (op.t === "share") {
      const known = op.target.includes("@") && d.emails.has(op.target.toLowerCase());
      const done = toyDirShare(d, { login: op.caller }, op.id, op.target, op.role, op.add === true);
      if (done === true && op.role && op.target.includes("@")) r.add(known ? "email-to-account" : "email-waits");
      if (done === "ambiguous") r.add("email-ambiguous");
      if (done === true && op.add) r.add("admin-lets-in");
      if (done === true && op.role && op.target == "fay@example.org" && !d.anyoneSignIn) r.add("email-invited");
    } else if (op.t === "join") {
      const waited = [...d.perms.values()].some((pm) => pm.has("dee@example.com"));
      if (toyJoin(d, "dee", "dee@example.com", ["workspace:example.com"], op.verified) && waited)
        r.add(op.verified ? "email-claimed" : "unverified-claims-nothing");
    } else if (op.t === "check") {
      const who = op.who ? { login: op.who, ...(op.onlyDoc ? { onlyDoc: op.onlyDoc } : {}) } : null;
      const role = toyDirRole(d, who, op.id);
      if (op.who === "bob" && role === "owner" && d.perms.get(op.id)?.get("bob") === "owner") r.add("user-keeps-doc-role");
      if (op.who && op.onlyDoc && op.onlyDoc !== op.id && role === null && d.docs.has(op.id)) r.add("only-doc-isolated");
    }
  }
  return r;
}
