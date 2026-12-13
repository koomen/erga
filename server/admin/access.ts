// /admin/access, the Access page: who may sign in to this server, and what its users can share. Three sections:
// Sign-in, one choice (anyone; only the people of one group; only the listed people: ./users.ts), which with single
// sign-on the provider decides; the admins (./users.ts), who can always sign in; and Sharing: whether users can share
// by link, and whether a share link opens signed out (client/admin/access.ts and users.ts change them). Where a group
// or single sign-on decides who signs in, the Organization name is with it: what a Share dialog calls everyone here.

import * as Effect from "effect/Effect";
import {
  type AccessRule,
  type ConfigEntry,
  RULE_KINDS,
  type RuleKind,
  SIGN_IN_KEY,
  SIGN_IN_RULES,
  type SignInRule,
} from "../directory/index.ts";
import { SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";
import { esc } from "../../shared/html.ts";
import { type LiveRow, type LiveRows, type Platform, type Session, whoOf } from "../platform.ts";
import { adminPage } from "./layout.ts";
import { settingRow } from "./settings.ts";
import { adminsSection, peopleList } from "./users.ts";

/** What the deploy fixes: its control is off, and says why. */
const fixed = (e: ConfigEntry) => (e.locked ? ` disabled title="Fixed by the deploy"` : "");

/** The switch for sharing by link: the public_sharing setting. */
const publicRow = (e: ConfigEntry) => {
  const on = e.value === true;
  return `<li class="setting" data-live="setting:public_sharing" data-sort="1">
    <div class="about"><label class="key" for="public-sharing" title="public_sharing">${esc(e.label!)}</label><p class="desc">${esc(e.description!)}</p></div>
    <div class="value"><label class="switch"><input type="checkbox" role="switch" id="public-sharing"${on ? " checked" : ""}${fixed(e)}><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">${on ? "On" : "Off"}</span></label></div>
  </li>`;
};

/**
 * The Organization name (the organization_name setting), with what decides who signs in: under the one group, or with
 * single sign-on. It saves as it is typed (client/admin/settings.ts), and follows the server in a list of its own.
 */
const orgRow = (e: ConfigEntry, gated: boolean) =>
  settingRow(
    gated
      ? {
          ...e,
          description: "Optional label for Share dialogs (defaults to “Everyone on this server”)",
          placeholder: "Everyone on this server",
        }
      : e,
    false,
    0
  );
const orgList = (e: ConfigEntry, gated: boolean) =>
  `<ol class="rows settings org-name" data-settings data-live-kind="setting" data-live-view="access-org" data-live-order="asc" data-live-at="${Date.now()}">
${orgRow(e, gated)}
    </ol>`;

/**
 * The switch for reading by a share link with no sign-in (the signed_out_links setting): off and disabled while users
 * can't share by link; with single sign-on, where the gate stops everyone who isn't signed in, no switch.
 */
const signedOutRow = (e: ConfigEntry, sharing: boolean, gated: boolean) => {
  const on = sharing && e.value === true;
  const desc = gated
    ? "This server's SSO gate requires sign-in on every document"
    : sharing
      ? e.description!
      : "Disabled while link sharing is off";
  const value = gated
    ? `<span class="unit">Blocked by SSO</span>`
    : `<label class="switch"><input type="checkbox" role="switch" id="signed-out-links"${on ? " checked" : ""}${sharing ? fixed(e) : " disabled"}><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">${on ? "On" : "Off"}</span></label>`;
  return `<li class="setting" data-live="setting:signed_out_links" data-sort="2">
    <div class="about"><label class="key" for="signed-out-links" title="signed_out_links">${esc(e.label!)}</label><p class="desc">${esc(desc)}</p></div>
    <div class="value">${value}</div>
  </li>`;
};

/** A kind of group, in the choice's form: its short name, an example, and what the server saw of it. */
const GROUP: Record<RuleKind, { name: string; like: string; seen: (s: { workspaces: string[]; orgs: string[] }) => string[] }> = {
  workspace: { name: "Google Workspace", like: "example.com", seen: (s) => s.workspaces },
  github_org: { name: "GitHub org", like: "my-org", seen: (s) => s.orgs },
};

/** What each rule's option says. */
const RULE_SAYS: Record<SignInRule, string> = {
  anyone: "Let anyone sign in",
  group: "Only people in this group",
  people: "Only these people",
};

/**
 * What the choice shows of the server now, for an open page (server/news/): the rule that is set, and the group. The
 * page's script reads it (client/admin/access.ts): the options and the fields stay as they are, with what is typed.
 */
const signInRow = (rule: SignInRule, group: AccessRule | undefined) =>
  `<li hidden data-live="${SIGN_IN_KEY}" data-sort="0" data-rule="${rule}" data-kind="${group?.kind ?? ""}" data-value="${esc(group?.value ?? "")}"></li>`;

/**
 * The one group, in its option: its kind (of those that this server's sign-in gives: shared/sign-in.ts) and its
 * domain or organization, which save as they change. A sign-in that gives no groups has no field.
 */
function groupForm(
  group: AccessRule | undefined,
  suggestions: { workspaces: string[]; orgs: string[] },
  providers: readonly string[],
  org: string
): string {
  const kinds = RULE_KINDS.filter((k) => providers.some((p) => SIGN_IN_PROVIDERS[p]?.groups?.kind == k));
  if (!kinds.length) return `<p class="note">This server's sign-in has no groups.</p>`;
  const kind = group && kinds.includes(group.kind) ? group.kind : kinds[0];
  return `<form class="add-rule">
      <select name="kind" aria-label="Kind of group">
        ${kinds.map((k) => `<option value="${k}" data-placeholder="${esc(GROUP[k].like)}"${k == kind ? " selected" : ""}>${esc(GROUP[k].name)}</option>`).join("\n        ")}
      </select>
      <input class="input" name="value" list="suggest-${kind}" value="${esc(group?.value ?? "")}" placeholder="${esc(GROUP[kind].like)}" aria-label="The group: the domain or the organization" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false">
    </form>
    ${kinds
      .map(
        (k) =>
          `<datalist id="suggest-${k}">${GROUP[k]
            .seen(suggestions)
            .map((v) => `<option value="${esc(v)}">`)
            .join("")}</datalist>`
      )
      .join("\n    ")}
    <p class="hint" id="rules-hint" role="status"></p>
    ${org}`;
}

/**
 * Sign-in: with single sign-on, a line that says so and the Organization name (`org`); else the choice, each option
 * with what it needs under it.
 */
function signInSection(
  rule: SignInRule | null,
  locked: boolean,
  bodies: Partial<Record<SignInRule, string>>,
  state: string,
  org: string
): string {
  const head = `<h3 class="sub-head" id="signin-head">Sign-in</h3>`;
  if (!rule)
    return `<section class="signin" aria-labelledby="signin-head">
    ${head}
    <ol class="rows settings"><li class="setting"><div class="about"><p class="key">Single sign-on</p></div><div class="value"><span class="unit">Managed by SSO</span></div></li></ol>
    ${org}
  </section>`;
  const option = (r: SignInRule, body = "") =>
    `<div class="choice${r == rule ? " on" : ""}" data-rule="${r}">
      <label class="choice-head"><input type="radio" name="sign-in" value="${r}"${r == rule ? " checked" : ""}${locked ? ` disabled title="Fixed by the deploy"` : ""}><span class="what">${RULE_SAYS[r]}</span></label>${body ? `\n      <div class="choice-body">${body}</div>` : ""}
    </div>`;
  return `<section class="signin" aria-labelledby="signin-head">
    ${head}
    <div class="choices" role="radiogroup" aria-labelledby="signin-head">
    ${SIGN_IN_RULES.map((r) => option(r, bodies[r])).join("\n    ")}
    </div>
    <p class="hint" id="signin-hint" role="status"></p>
    <ol hidden class="signin-state" data-live-kind="signin" data-live-view="access" data-live-order="asc" data-live-at="${Date.now()}">${state}</ol>
  </section>`;
}

/** /admin/access: who can sign in, the admins, and what users can share. */
export async function accessPage(platform: Platform, session: Session) {
  const who = whoOf(session),
    { rules, config } = platform.directory;
  const gated = platform.signIn.mode == "gate";
  const [list, suggestions, rule, sharing, signedOut, named, people, admins] = await Promise.all([
    Effect.runPromise(rules.list(who)),
    Effect.runPromise(rules.suggestions(who)),
    gated ? null : Effect.runPromise(config.entry("sign_in")),
    Effect.runPromise(config.entry("public_sharing")),
    Effect.runPromise(config.entry("signed_out_links")),
    Effect.runPromise(config.entry("organization_name")),
    peopleList(platform, session),
    adminsSection(platform, session),
  ]);
  return adminPage({
    session,
    title: "Access",
    here: "access",
    body: `
  ${signInSection(
    rule ? (rule.value as SignInRule) : null,
    !!rule?.locked,
    { group: groupForm(list[0], suggestions, platform.directory.providers, orgList(named, false)), people },
    rule ? signInRow(rule.value as SignInRule, list[0]) : "",
    orgList(named, true)
  )}
  ${admins}
  <section class="everyone" aria-labelledby="public-head">
    <h3 class="sub-head" id="public-head">Sharing</h3>
    <ol class="rows settings" data-live-kind="setting" data-live-view="access" data-live-order="asc" data-live-at="${Date.now()}">
    ${publicRow(sharing)}
    ${signedOutRow(signedOut, sharing.value === true, gated)}
    </ol>
    <p class="hint" id="public-hint" role="status"></p>
  </section>`,
  });
}

/** The rows of /admin/access that `keys` name (the sign-in's state, the two switches of Sharing), as they are now (server/news/). */
export const accessRows: LiveRows = Effect.fnUntraced(function* (platform: Platform, session: Session, keys: string[]) {
  const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
  const { rules, config } = platform.directory;
  const gated = platform.signIn.mode == "gate";
  // (Each key is one of the settings, so none refuses.)
  const entry = (key: string) => Effect.orDie(config.entry(key, { fresh: true }));
  // As the database has them now: the change was likely made in another isolate, whose memory this one doesn't share
  // (the settings: server/news/routes.ts).
  if (SIGN_IN_KEY in out && !gated) {
    rules.forget();
    const [list, rule] = yield* Effect.all([rules.list(whoOf(session)), entry("sign_in")], { concurrency: "unbounded" });
    out[SIGN_IN_KEY] = { html: signInRow(rule.value as SignInRule, list[0]), sort: 0 };
  }
  if ("setting:public_sharing" in out) out["setting:public_sharing"] = { html: publicRow(yield* entry("public_sharing")), sort: 1 };
  if ("setting:signed_out_links" in out) {
    const sharing = (yield* entry("public_sharing")).value as boolean;
    out["setting:signed_out_links"] = { html: signedOutRow(yield* entry("signed_out_links"), sharing, gated), sort: 2 };
  }
  return out;
});

/**
 * The Organization name's row, as it is now, for an open /admin/access (server/news/, which asks the database afresh).
 * For an admin only, as its page is: the settings' list refuses anyone else.
 */
export const accessOrgRows: LiveRows = Effect.fnUntraced(function* (platform: Platform, session: Session, keys: string[]) {
  const out: Record<string, LiveRow> = {};
  if (!keys.includes("setting:organization_name")) return out;
  const e = (yield* platform.directory.config.list(whoOf(session))).find((x) => x.key == "organization_name")!;
  out["setting:organization_name"] = { html: orgRow(e, platform.signIn.mode == "gate"), sort: 0 };
  return out;
});
