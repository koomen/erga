// Who may sign in to the server by a group: the one access rule (the access_rules table,
// server/migrations/0004_drop_server_roles.sql; the Access page), which decides while the setting sign_in is group
// (Directory.maySignIn). Specific people are users (server/directory/users.ts, people.ts).
//
//   The group is WHO:
//     - a Google Workspace organization (named by its domain, matched on the hd claim Google gives a Workspace
//       account at sign-in: a personal account, gmail.com's, has none, so it never matches)
//     - a GitHub organization (its active members, private ones too, as GitHub answers the person's token at each sign-in)
//
// The group lets its members sign in as users; it can't deny. A server has one group at most: a new one takes its place.
// On the server every signed-in person is either an admin or a user: what they can do on each document is decided by
// the document's own shares (Directory.decide).

import * as Effect from "effect/Effect";
import { changeLogEntry } from "../../shared/attribution.ts";
import { groupsOf } from "./identities.ts";
import type { Sql } from "./model.ts";
import { type Actor, NotAllowed, type Users } from "./users.ts";

export type RuleKind = "workspace" | "github_org";
export const RULE_KINDS: readonly RuleKind[] = ["workspace", "github_org"];

/** A rule, as the Access page and the admin agent see it. */
export interface AccessRule {
  id: number;
  kind: RuleKind;
  /** The domain or the organization. */
  value: string;
  created: number;
  addedBy: string | null;
  addedVia?: string | null;
}

/** What the rules read of a person: the groups their sign-ins said they are in (groupOf). */
export interface Facts {
  groups: string[];
}

/** A group as a sign-in names it and a rule matches it: a rule's kind and its value. */
export const groupOf = (kind: RuleKind, value: string) => `${kind}:${value.trim().toLowerCase()}`;

/** How each kind of rule is named, for a person (the page) or an agent. */
export const KIND_LABEL: Record<RuleKind, string> = {
  workspace: "Google Workspace organization",
  github_org: "GitHub organization",
};

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;

/** A rule's WHO as given, checked and tidied; a NotAllowed says what's wrong. */
export const ruleValue = Effect.fnUntraced(function* (kind: RuleKind, raw: unknown): Effect.fn.Return<string, NotAllowed> {
  const v = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "");
  if (!v) return yield* new NotAllowed({ message: `Give the ${KIND_LABEL[kind]}'s ${kind == "workspace" ? "domain" : "login"}.` });
  if (kind == "workspace" && !DOMAIN.test(v))
    return yield* new NotAllowed({
      message: `"${v}" isn't a domain: a Google Workspace organization is named by its domain, like example.com.`,
    });
  if (kind == "github_org" && !NAME.test(v)) return yield* new NotAllowed({ message: `"${v}" isn't a GitHub organization's login.` });
  return v;
});

/** Whether a rule matches a person. */
const matches = (r: AccessRule, f: Facts) => f.groups.includes(groupOf(r.kind, r.value));

interface Row {
  id: number;
  kind: RuleKind;
  value: string;
  created: number;
  added_by: string | null;
  added_via: string | null;
}
const fromRow = (r: Row): AccessRule => ({
  id: Number(r.id),
  kind: r.kind,
  value: r.value,
  created: Number(r.created),
  addedBy: r.added_by,
  ...(r.added_via ? { addedVia: r.added_via } : {}),
});

/** The key, on the open Access page (server/news/), of who can sign in: the rule that is set, and the group. */
export const SIGN_IN_KEY = "signin:rule";

export class AccessRules {
  private remembered: { at: number; rules: AccessRule[] } | null = null;
  /** Goes up at each change here, so what's remembered of a person's sign-in admission is asked again (Directory.maySignIn). */
  version = 0;

  constructor(
    private sql: Sql,
    private users: Users
  ) {}

  /** The group, as a list of one or none (remembered a few seconds: every request asks). */
  async all(opts?: { fresh?: boolean }): Promise<AccessRule[]> {
    if (!opts?.fresh && this.remembered && Date.now() - this.remembered.at < 10_000) return this.remembered.rules;
    const rows = (await this.sql.all<Row>("SELECT * FROM access_rules")).map(fromRow);
    const rules = rows.sort((a, b) => RULE_KINDS.indexOf(a.kind) - RULE_KINDS.indexOf(b.kind) || a.value.localeCompare(b.value));
    this.remembered = { at: Date.now(), rules };
    return rules;
  }

  /** Forgets the group remembered: something it decides with changed elsewhere (a user, who can sign in). */
  forget(): void {
    this.remembered = null;
    this.version++;
  }

  /** Whether the group has this person. */
  async matches(f: Facts, opts?: { fresh?: boolean }): Promise<boolean> {
    for (const r of await this.all(opts)) if (matches(r, f)) return true;
    return false;
  }

  // ------------------------------------------------------------ admin only

  list(by: Actor): Effect.Effect<AccessRule[], NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      return yield* Effect.promise(() => this.all());
    });
  }

  /** Sets the one group whose members may sign in while sign_in is group: it takes the place of the group before it. */
  set(by: Actor, input: { kind: unknown; value?: unknown }): Effect.Effect<AccessRule, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const kind = String(input.kind) as RuleKind;
      if (!RULE_KINDS.includes(kind))
        return yield* new NotAllowed({ message: `"${input.kind}" isn't a kind of group: ${RULE_KINDS.join(", ")}.` });
      const value = yield* ruleValue(kind, input.value);
      const before = yield* Effect.promise(() => this.all({ fresh: true }));
      if (before.length == 1 && before[0].kind == kind && before[0].value == value) return before[0];
      const at = Date.now();
      yield* Effect.promise(() =>
        this.sql.batch([
          ["DELETE FROM access_rules"],
          [
            "INSERT INTO access_rules (kind, value, created, added_by, added_via) VALUES (?1, ?2, ?3, ?4, ?5)",
            kind,
            value,
            at,
            by.login.toLowerCase(),
            by.via ?? null,
          ],
          ...before.map((r) => logged(by, at, { event: "removed", kind: r.kind, value: r.value })),
          logged(by, at, { event: "added", kind, value }),
        ])
      );
      this.forget();
      yield* Effect.promise(() => this.users.pagesChanged([SIGN_IN_KEY]));
      return (yield* Effect.promise(() => this.all()))[0];
    });
  }

  /** Takes the group away: while sign_in is group, only admins sign in until a group is set. */
  clear(by: Actor): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const before = yield* Effect.promise(() => this.all({ fresh: true }));
      if (!before.length) return;
      const at = Date.now();
      yield* Effect.promise(() =>
        this.sql.batch([
          ["DELETE FROM access_rules"],
          ...before.map((r) => logged(by, at, { event: "removed" as const, kind: r.kind, value: r.value })),
        ])
      );
      this.forget();
      yield* Effect.promise(() => this.users.pagesChanged([SIGN_IN_KEY]));
    });
  }

  /** What the page offers as WHO: the Workspace domains and GitHub organizations of people who signed in here. */
  suggestions(by: Actor): Effect.Effect<{ workspaces: string[]; orgs: string[] }, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const rows = yield* Effect.promise(() => this.sql.all<{ groups: string }>("SELECT groups FROM identities WHERE groups IS NOT NULL"));
      const of = (kind: RuleKind) =>
        [
          ...new Set(
            rows
              .flatMap((r) => groupsOf(r.groups))
              .filter((g) => g.startsWith(`${kind}:`))
              .map((g) => g.slice(kind.length + 1))
          ),
        ].sort();
      return { workspaces: of("workspace"), orgs: of("github_org") };
    });
  }
}

/** The changelog's entry for a change to the rules. */
const logged = (by: Actor, at: number, access: { event: "added" | "removed"; kind: RuleKind; value: string }) =>
  changeLogEntry(at, by.login, by.via, [{ key: "access", from: null, to: null, access }], by.grant);
