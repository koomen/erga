// How a new account gets its username: the setting `usernames` (server/directory/settings.ts), a radio on /admin/auth.
//
//   github   the GitHub username. Only while GitHub is the only sign-in provider that is on: then each login is one
//            person's.
//   email    the part of the email address before the @. With a gate in front (single sign-on), always, whatever
//            is set or the deploy's default: the organization's own sign-in is the one way in, and the admin has no
//            other rule to choose. Else only while Google is the only provider that is on and
//            only the people of one group sign in, a Google Workspace: then that Workspace's addresses are the one
//            way in, and each prefix is one person's. A person outside that Workspace (an admin), or whose address
//            has another domain, chooses.
//   choose   each new person chooses (/auth/username). Not with single sign-on.
//
// The condition is asked when the rule is set (set_setting refuses a rule that can't apply) and again at each first
// sign-in. An admin's change that would stop the rule that is set (a second provider on, another sign-in rule) asks
// first: after it, the rule is choose (server/operations/admin.ts, keepsUsernames; RULE_ENDS has the question). A rule
// whose condition stopped another way (the deploy's sign-in changed) has no effect, and the page shows choose.
//
// A rule never makes a second account of one name: a name that is not free (an older account's, a reserved one, two
// addresses that give the same name) goes to the username step, where its person chooses another (accounts.ts).
// `whyNot` and `assigned` decide, with no IO; `usernameFacts` reads what they decide with.

import { groupOf, type RuleKind, USERNAME_RULES, usernameFrom, type UsernameRule, type Vouched } from "../directory/index.ts";
import type { Platform } from "../platform.ts";
import { providerName, SSO } from "../../shared/sign-in.ts";
import { signInChoices } from "./settings.ts";

/** What the rules' conditions read of the server. */
export interface UsernameFacts {
  /** The ways to sign in that are on: the providers' ids; with a gate in front, the gate alone (SSO). */
  ways: string[];
  /** The group whose members sign in, while the rule that is set is group (the Access page); else null. */
  group: { kind: RuleKind; value: string } | null;
}

/** Each rule, as the page names it, and the line under its name: what it does, and what it requires. */
export const RULE_LABEL: Record<UsernameRule, string> = {
  github: "GitHub username",
  email: 'Email prefix, e.g. "pete" for pete@example.com',
  choose: "Users choose their own usernames",
};
export const RULE_ABOUT: Record<UsernameRule, string> = {
  github: "New users get their GitHub username. Requires GitHub to be the only provider.",
  email: "Requires either SSO, or OAuth with Google as the only provider, and access limited to a single Google Workspace.",
  choose: "Each new user chooses a username when they first sign in.",
};

/** What an admin reads before a change that stops the rule that is set: to proceed makes the rule choose. */
export const RULE_ENDS: Record<Exclude<UsernameRule, "choose">, string> = {
  github:
    "Usernames are assigned based on GitHub username, which requires GitHub to be the only provider. If you proceed, each new user will choose their own username.",
  email:
    "Usernames are assigned based on email prefix, which requires access limited to a single Google Workspace. If you proceed, each new user will choose their own username.",
};

/** What stops a rule now, for an admin ("Google is off; GitHub is on"); null: it can apply. */
export function whyNot(rule: UsernameRule, f: UsernameFacts): string | null {
  if (sso(f)) return rule == "email" ? null : "this server uses single sign-on";
  if (rule == "choose") return null;
  const provider = rule == "github" ? "github" : "google";
  const now = f.ways.includes(SSO)
    ? ["this server uses single sign-on"]
    : [
        ...(f.ways.includes(provider) ? [] : [`${providerName(provider)} is off`]),
        ...f.ways.filter((w) => w != provider).map((w) => `${providerName(w)} is on`),
      ];
  if (rule == "email") {
    if (!f.group) now.push("sign-in isn't limited to one group");
    else if (f.group.kind != "workspace") now.push("the group is a GitHub organization");
  }
  return now.length ? now.join("; ") : null;
}

/** Whether a gate in front (single sign-on) is the one way in. */
const sso = (f: UsernameFacts) => f.ways.length == 1 && f.ways[0] == SSO;

/** The rules the admin is offered: with single sign-on only email, the one that applies there. */
export const offered = (f: UsernameFacts): readonly UsernameRule[] => (sso(f) ? ["email"] : USERNAME_RULES);

/** The rule that names a new account now: email with single sign-on; else the one that is set, or choose while it can't apply. */
export const ruleNow = (rule: UsernameRule, f: UsernameFacts): UsernameRule => (sso(f) ? "email" : whyNot(rule, f) ? "choose" : rule);

/**
 * The username the rule gives this person, as their sign-in names them; null: they choose (the rule is choose, its
 * condition does not hold now, or it does not cover them).
 */
export function assigned(set: UsernameRule, f: UsernameFacts, v: Vouched): string | null {
  const rule = ruleNow(set, f);
  if (rule == "choose" || v.provider != f.ways[0]) return null;
  if (rule == "github") return usernameFrom(v.handle) || null;
  // The address the provider calls them by, which it verified.
  const email = v.handle.toLowerCase();
  if (!v.emails.some((e) => e.verified && e.email.toLowerCase() == email)) return null;
  // (A gate in front has no group rule to ask: whyNot.)
  const domain = v.provider == SSO ? null : f.group?.value;
  if (v.provider != SSO && domain == null) return null;
  if (domain != null && !(v.groups?.includes(groupOf("workspace", domain)) && email.endsWith(`@${domain}`))) return null;
  return usernameFrom(email) || null;
}

/** What the rules' conditions read, as the server is now. */
export async function usernameFacts(platform: Pick<Platform, "own" | "signIn" | "directory">): Promise<UsernameFacts> {
  const [ways, rules, rule] = await Promise.all([signInChoices(platform), platform.directory.rules.all(), platform.directory.signIn()]);
  return { ways: ways.map((w) => w.id), group: (rule == "group" && rules[0]) || null };
}
