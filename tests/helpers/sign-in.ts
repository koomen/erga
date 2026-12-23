// The people and the directory of the tests of who may use the server (tests/unit/server/access.test.ts,
// access-shares.test.ts).

import * as Effect from "effect/Effect";
import { Directory, groupOf, type RuleKind, type Vouched } from "../../server/directory/index.ts";
import { memory } from "./memory-sql.ts";

export const ADMIN = { login: "koomen", admin: true };
// As each provider's sign-in gives them (server/identity/providers.ts): Google's Workspace (its hd claim; none: a
// personal account), GitHub's organizations (null: not asked, so those of the last sign-in stand).
export const google = (sub: string, email: string, hd: string | null = null, verified = true): Vouched => ({
  provider: "google",
  subject: sub,
  handle: email,
  name: null,
  emails: [{ email, verified }],
  groups: hd ? [groupOf("workspace", hd)] : [],
});
export const github = (id: number, login: string, orgs: string[] | null = null): Vouched => ({
  provider: "github",
  subject: String(id),
  handle: login,
  name: null,
  emails: [],
  groups: orgs?.map((o) => groupOf("github_org", o)) ?? null,
});
/** The pretend GitHub's public users API: every login is an account (its id from its length and first letter), but no-such-*. */
export const lookup = (_provider: string, login: string) =>
  Effect.succeed(login.startsWith("no-such-") ? null : { subject: String(1000 + login.length * 100 + login.charCodeAt(0)), handle: login });
export const fresh = (more: ConstructorParameters<typeof Directory>[1] = {}) =>
  new Directory(memory(), { admins: ["koomen"], providers: ["github", "google"], lookup, ...more });
/** The one group whose members sign in, and the rule that makes it decide. */
export const group = async (dir: Directory, kind: RuleKind, value: string) => {
  const rule = await Effect.runPromise(dir.rules.set(ADMIN, { kind, value }));
  await Effect.runPromise(dir.setSignIn(ADMIN, "group"));
  return rule;
};
