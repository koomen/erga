// /admin/access, the Access page: who may sign in to this server, and whether users can share by link. Three sections:
// the groups (each rule: a group whose members may sign in), the users with an explicit role (./users.ts: Admin or
// User), and everyone else: Anyone can sign in (on OAuth servers; with single sign-on the provider decides who is in),
// whether users can share with anyone with the link, and the published sites, which are always public
// (client/admin/access.ts and users.ts change them).

import { type AccessRule, type ConfigEntry, KIND_LABEL, RULE_KINDS, type RuleKind, ruleKey, SETTINGS } from "../directory/index.ts";
import { SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";
import { ICON } from "../pages/index.ts";
import { esc } from "../../shared/html.ts";
import { type LiveRow, type LiveRows, type Platform, type Session, whoOf } from "../platform.ts";
import { adminPage } from "./layout.ts";
import { usersSection } from "./users.ts";

/** A rule's place: the list's order (by kind and value: AccessRules.all). */
const ruleSort = (r: AccessRule) => `${RULE_KINDS.indexOf(r.kind)}:${r.value}`;

/** One group rule's row: who, and Remove. */
function ruleRow(r: AccessRule): string {
  return `  <li data-id="${r.id}" data-kind="${r.kind}" data-live="${esc(ruleKey(r.kind, r.value))}" data-sort="${esc(ruleSort(r))}">
    <div class="who"><span class="title">${esc(r.value)}</span><span class="kind">${esc(KIND_LABEL[r.kind])}</span></div>
    <button type="button" class="act remove-rule" aria-label="Remove the rule for ${esc(r.value)}" title="Remove this rule">${ICON.delete}</button>
  </li>`;
}

/** What the deploy fixes: its control is off, and says why. */
const fixed = (e: ConfigEntry) => (e.locked ? ` disabled title="Fixed by the deploy"` : "");

/** Open sign-in: the anyone_sign_in setting, on OAuth servers only (with single sign-on, the provider decides who is in). */
const anyoneRow = (e: ConfigEntry) => {
  const on = e.value === true;
  return `<li class="setting" data-live="setting:anyone_sign_in" data-sort="0">
    <div class="about"><label class="key" for="anyone-sign-in" title="anyone_sign_in">${esc(SETTINGS.anyone_sign_in.label!)}</label><p class="desc">${esc(SETTINGS.anyone_sign_in.description!)}</p></div>
    <div class="value"><label class="switch"><input type="checkbox" role="switch" id="anyone-sign-in"${on ? " checked" : ""}${fixed(e)}><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">${on ? "On" : "Off"}</span></label></div>
  </li>`;
};

/** The switch for sharing with anyone with the link: the public_sharing setting, as the Access page shows it. */
const publicRow = (e: ConfigEntry, gated = false) => {
  const on = e.value === true;
  const label = gated ? "Users can share by link" : SETTINGS.public_sharing.label!;
  const desc = gated
    ? "Users can make documents accessible to anyone who can sign in to this server, with the link"
    : SETTINGS.public_sharing.description!;
  return `<li class="setting" data-live="setting:public_sharing" data-sort="1">
    <div class="about"><label class="key" for="public-sharing" title="public_sharing">${esc(label)}</label><p class="desc">${esc(desc)}</p></div>
    <div class="value"><label class="switch"><input type="checkbox" role="switch" id="public-sharing"${gated ? ' data-gated="1"' : ""}${on ? " checked" : ""}${fixed(e)}><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">${on ? "On" : "Off"}</span></label></div>
  </li>`;
};

/** A published document's row: no control. */
const PUBLISHED_ROW = `<li class="setting" data-sort="2">
    <div class="about"><p class="key">Published sites</p><p class="desc">A document that an admin publishes to a domain is public on that domain, always.</p></div>
    <div class="value"><span class="unit">Always public</span></div>
  </li>`;

/** A kind of group, in the form that adds a rule: its short name, an example, and what the server saw of it. */
const GROUP: Record<RuleKind, { name: string; like: string; seen: (s: { workspaces: string[]; orgs: string[] }) => string[] }> = {
  workspace: { name: "Google Workspace", like: "example.com", seen: (s) => s.workspaces },
  github_org: { name: "GitHub org", like: "my-org", seen: (s) => s.orgs },
};

/**
 * The group rules on the Access page: each rule a row; a form adds one, of the kinds of group that this server's
 * sign-in gives (`providers`: shared/sign-in.ts). A sign-in that gives no groups has no form.
 */
function rulesSection(rules: AccessRule[], suggestions: { workspaces: string[]; orgs: string[] }, providers: readonly string[]): string {
  const kinds = (Object.keys(GROUP) as (keyof typeof GROUP)[]).filter((k) =>
    providers.some((p) => SIGN_IN_PROVIDERS[p]?.groups?.kind == k)
  );
  const form = kinds.length
    ? `<form class="add-rule">
      <select name="kind" aria-label="Who">
        ${kinds.map((k) => `<option value="${k}" data-placeholder="${esc(GROUP[k].like)}">${esc(GROUP[k].name)}</option>`).join("\n        ")}
      </select>
      <input class="input" name="value" list="suggest-${kinds[0]}" placeholder="${esc(GROUP[kinds[0]].like)}" aria-label="The domain or the organization" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false" required>
      <button class="new">Add group</button>
    </form>
    ${kinds
      .map(
        (k) =>
          `<datalist id="suggest-${k}">${GROUP[k]
            .seen(suggestions)
            .map((v) => `<option value="${esc(v)}">`)
            .join("")}</datalist>`
      )
      .join("\n    ")}`
    : `<p class="note">This server's sign-in has no groups.</p>`;
  return `<section class="rules" aria-labelledby="rules-head">
    <h3 class="sub-head" id="rules-head">Groups</h3>
    <p class="lede">Grant access to everyone in your github or google workspace</p>
    ${form}
    <p class="hint" id="rules-hint" role="status"></p>
    <ol class="rows rules" data-live-kind="rule" data-live-view="access" data-live-order="asc" data-live-at="${Date.now()}">
${rules.map(ruleRow).join("\n")}
    </ol>
  </section>`;
}

/** /admin/access: the groups, the users, and everyone else. */
export async function accessPage(platform: Platform, session: Session) {
  const who = whoOf(session),
    { rules, config } = platform.directory;
  const gated = platform.signIn.mode == "gate";
  const [list, suggestions, anyone, sharing, users] = await Promise.all([
    rules.list(who),
    rules.suggestions(who),
    gated ? null : config.entry("anyone_sign_in"),
    config.entry("public_sharing"),
    usersSection(platform, session),
  ]);
  return adminPage({
    session,
    title: "Access",
    here: "access",
    body: `
  ${rulesSection(list, suggestions, platform.directory.providers)}
  ${users}
  <section class="everyone" aria-labelledby="public-head">
    <h3 class="sub-head" id="public-head">Everyone else</h3>
    <p class="lede">${gated ? "Anyone who can sign in to this server" : "The general public"}</p>
    <ol class="rows settings" data-live-kind="setting" data-live-view="access" data-live-order="asc" data-live-at="${Date.now()}">
    ${anyone ? anyoneRow(anyone) : ""}
    ${publicRow(sharing, gated)}
    ${PUBLISHED_ROW}
    </ol>
    <p class="hint" id="public-hint" role="status"></p>
  </section>`,
  });
}

/** The rows of /admin/access that `keys` name ("rule:<kind>:<value>", "setting:anyone_sign_in", "setting:public_sharing"), as they are now (server/news/). */
export const accessRows: LiveRows = async (platform, session, keys) => {
  const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
  const { rules, config } = platform.directory;
  // As the database has them now: the change was likely made in another isolate, whose memory this one doesn't share
  // (the settings: server/news/routes.ts).
  rules.forget();
  for (const r of await rules.list(whoOf(session))) {
    const key = ruleKey(r.kind, r.value);
    if (key in out) out[key] = { html: ruleRow(r), sort: ruleSort(r) };
  }
  const gated = platform.signIn.mode == "gate";
  if ("setting:anyone_sign_in" in out && !gated)
    out["setting:anyone_sign_in"] = { html: anyoneRow(await config.entry("anyone_sign_in", { fresh: true })), sort: 0 };
  if ("setting:public_sharing" in out)
    out["setting:public_sharing"] = { html: publicRow(await config.entry("public_sharing", { fresh: true }), gated), sort: 1 };
  return out;
};
