// The histories of `security.isolate-caches` (isolate-caches-laws.ts): how alice, the document and the
// signed-out browser start, and the steps on two isolates of one database. No oracle of its own.

import { Schema } from "effect";

export type Iso = "A" | "B";

const OpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("tick"), ms: Schema.Literals([1, 500, 5_000, 10_500]) }),
  Schema.Struct({ t: Schema.Literal("clearRole"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("setRole"), iso: Schema.Literals(["A", "B"]), role: Schema.Literals(["admin", "user"]) }),
  Schema.Struct({ t: Schema.Literal("signOut"), iso: Schema.Literals(["A", "B"]), reissue: Schema.Boolean }),
  Schema.Struct({
    t: Schema.Literal("share"),
    iso: Schema.Literals(["A", "B"]),
    who: Schema.Literals(["alice", "*", "/s"]),
    role: Schema.NullOr(Schema.Literals(["editor", "commenter", "viewer"])),
  }),
  // An admin somewhere else (neither isolate) turns the switch "a share link opens signed out" on or off.
  Schema.Struct({ t: Schema.Literal("linkSwitch"), on: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("revokeGrant"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("reqCookie"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("reqSso"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("reqUnknownSso"), iso: Schema.Literals(["A", "B"]) }),
  Schema.Struct({ t: Schema.Literal("deleteUserRow") }),
  Schema.Struct({
    t: Schema.Literal("reqPublic"),
    iso: Schema.Literals(["A", "B"]),
    target: Schema.Literals(["doc", "home"]),
    warmView: Schema.Boolean,
    forgedHeaders: Schema.Boolean,
    /** The browser sends the cookie of the share link it opened signed out before the history starts. */
    reader: Schema.Boolean,
  }),
  Schema.Struct({
    t: Schema.Literal("reqDocDirect"),
    iso: Schema.Literals(["A", "B"]),
    forgedHeaders: Schema.Boolean,
  }),
  Schema.Struct({ t: Schema.Literal("reqBearer"), iso: Schema.Literals(["A", "B"]) }),
]);

export const CacheHistorySchema = Schema.Struct({
  /**
   * How alice starts. "admin" and "user" (a listed user): only the listed people sign in. "group" and
   * "listed-outside-group": only the one group's members sign in, and she is its member and not listed, or listed and
   * not its member.
   */
  initRole: Schema.Literals(["admin", "user", "group", "listed-outside-group"]),
  initDocRole: Schema.NullOr(Schema.Literals(["editor", "commenter", "viewer"])),
  /** The document starts shared with everyone on the server ("*", viewer). */
  initEveryone: Schema.Boolean,
  /**
   * The browser where nobody is signed in opened the document's share link before the history starts. "reads": the link
   * is still the document's and a link opens signed out. "link-reset": the owner reset the link since. "switch-off":
   * the admins turned the switch off since.
   */
  initReader: Schema.Literals(["reads", "link-reset", "switch-off"]),
  bearerAdminScope: Schema.Boolean,
  ops: Schema.Array(OpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
});
export type CacheHistory = typeof CacheHistorySchema.Type;
