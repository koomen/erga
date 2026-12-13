// /admin/documents, the Documents page: what governs the documents of this server. The settings for new documents and
// for their files (how long an unedited new document stays, the largest file, the largest project), the standard
// templates (what New offers everyone), and the published sites: the document on each domain.

import { link, TEMPLATES } from "../pages/index.ts";
import { esc } from "../../shared/html.ts";
import * as Effect from "effect/Effect";
import { type LiveRow, type LiveRows, type Platform, type Session, whoOf } from "../platform.ts";
import { templateLine } from "../../shared/templates.ts";
import { adminPage } from "./layout.ts";
import { setAt } from "./parts.ts";
import { PAGE_SETTINGS, settingLiveRows, settingsSection } from "./settings.ts";
import { addressOf } from "../../document/model/names.ts";
import { domainName, ERGA, ergaName, sitesOf } from "../sites/index.ts";

/** The Sites row's key among the page's live rows. */
const SITES = "setting:sites";

/**
 * The Sites row: one line for each domain, with the document that has it (server/sites/). It only shows the links: a
 * person changes them in the document's settings ("Publish to"), which read the same state.
 */
async function sitesRow(platform: Platform, session: Session, origin: string): Promise<string> {
  const erga = ergaName(platform, origin);
  const sites = await sitesOf(platform);
  const lines = await Promise.all(
    sites.map(async ({ domain, status }) => {
      const doc = status.doc ? await platform.directory.get(status.doc) : null;
      const own = status.live && status.live.doc == status.doc ? status.live : null;
      const linked = doc
        ? `<a href="${esc(link(addressOf(doc), session))}">${esc(doc.title)}</a>`
        : `<span class="free">${status.doc ? "missing" : "Free"}</span>`;
      const state = !status.doc
        ? ""
        : own
          ? `<span class="dot on" aria-hidden="true"></span>Published${own.version != null ? ` v${own.version}` : ""}`
          : `<span class="dot" aria-hidden="true"></span>Not published`;
      return `<tr data-domain="${esc(domain == ERGA ? "erga" : domain)}"><td class="domain">${esc(domainName(domain, erga))}</td><td>${linked}</td><td class="state">${state}</td></tr>`;
    })
  );
  // The link made last: when, and by whom.
  const last = sites.filter((s) => s.status.linked).sort((a, b) => b.status.linked!.at - a.status.linked!.at)[0];
  const set = last
    ? `<p class="set">${esc(domainName(last.domain, erga))} set ${esc(setAt(last.status.linked!.at))}${last.status.linked!.by ? ` by ${esc(last.status.linked!.by)}` : ""}</p>`
    : "";
  return `  <li class="sites" data-live="${SITES}" data-sort="0">
    <p class="key">Sites</p>
    <p class="desc">Admins can publish documents to the following domains. To add a domain to this list, deploy erga with <code>bun erga deploy &lt;host&gt; --domain &lt;domain&gt;</code></p>
    <table class="site-list"><tbody>${lines.join("")}</tbody></table>
    ${set}
  </li>`;
}

/**
 * The Standard templates row: what New's dialog offers everyone, in its order. The built-in templates that are on
 * (the setting templates_off holds the others; Document always stays), then the documents an admin added
 * (server/directory/lists.ts, standard), each with its page's description as it is now, and whose it is. Remove takes
 * one off, and Add template's dialog offers what is not on the list: the built-in ones that are off, and the
 * documents this admin may share (only such a one can they add: everyone gets to copy it). The page's script makes
 * the changes (client/admin/templates.ts: set_setting, template_document), and shows the page again.
 */
async function templatesRow(platform: Platform, session: Session): Promise<string> {
  const dir = platform.directory,
    who = whoOf(session);
  const [off, standard, mine] = await Promise.all([
    dir.config.get("templates_off"),
    dir.lists.standard(),
    platform.docs.list(who.login, { view: "documents" }),
  ]);
  const remove = (name: string) => `<button type="button" class="pill remove" aria-label="Remove ${esc(name)}">Remove</button>`;
  const built = TEMPLATES.filter((t) => !off.includes(t.id)).map(
    (t) =>
      `<tr data-template="${esc(t.id)}"><td><b>${esc(t.name)}</b><span>${esc(t.description)}</span></td><td class="state">${t.id == TEMPLATES[0].id ? "Stays" : remove(t.name)}</td></tr>`
  );
  const docs = await Promise.all(
    standard.map(async (d) => {
      // (anyone: an admin sees the list whole, also a document on it they can't open.)
      const description = (await platform.docs.view(d.id, who, { page: "", anyone: true }))?.head?.description;
      return `<tr data-doc="${esc(d.id)}"><td><a href="${esc(link(addressOf(d), session))}">${esc(d.title)}</a><span>${esc(templateLine(description, d.owner, who.login))}</span></td><td class="state">${remove(d.title)}</td></tr>`;
    })
  );
  const on = new Set(standard.map((d) => d.id));
  const choices = [
    ...TEMPLATES.filter((t) => off.includes(t.id)).map(
      (t) => `<button type="button" data-template="${esc(t.id)}"><b>${esc(t.name)}</b><span>${esc(t.description)}</span></button>`
    ),
    ...mine
      .filter((d) => d.shares.sharers == "you" && !on.has(d.id))
      .map(
        (d) =>
          `<button type="button" data-doc="${esc(d.id)}"><b>${esc(d.title)}</b><span>${d.role == "owner" ? "yours" : `${esc(d.owner)}’s; you may share it`}</span></button>`
      ),
  ];
  return `  <li class="templates" data-off="${esc(JSON.stringify(off))}">
    <p class="key">Standard templates</p>
    <p class="desc">What everyone on this server sees when they press New, above their own templates. Add a document, or remove what nobody uses.</p>
    <table class="site-list"><tbody>${built.join("")}${docs.join("")}</tbody></table>
    <p class="add-row"><button type="button" class="pill add">Add template</button><span class="hint" role="alert"></span></p>
    <dialog class="add-template" aria-labelledby="add-template-title">
      <h2 id="add-template-title">Add template</h2>
      <div class="choices">${choices.join("")}</div>
      <p class="which">Only documents you may share are listed.</p>
      <p class="ask" hidden></p>
      <p class="hint" role="alert"></p>
      <div class="buttons"><button type="button" class="cancel">Cancel</button><button type="button" class="primary" hidden>Add for everyone</button></div>
    </dialog>
  </li>`;
}

/** /admin/documents. */
export async function documentsPage(platform: Platform, session: Session, origin: string) {
  const [settings, templates, sites] = await Promise.all([
    settingsSection(platform, session, PAGE_SETTINGS.documents, "admin-documents"),
    templatesRow(platform, session),
    sitesRow(platform, session, origin),
  ]);
  return adminPage({
    session,
    title: "Documents",
    here: "documents",
    body: `
  <section aria-labelledby="page-head">
    ${settings}
  </section>
  <section class="published" aria-label="Standard templates">
    <ol class="rows settings">
${templates}
    </ol>
  </section>
  <section class="published" aria-label="Published sites">
    <ol class="rows settings" data-live-kind="setting" data-live-view="admin-sites" data-live-at="${Date.now()}">
${sites}
    </ol>
  </section>`,
  });
}

/**
 * The rows of /admin/documents that `keys` name, as they are now, for an open page (server/news/). Its two lists show
 * rows of one kind ("setting:<key>"), so each has a view of its own, which knows only its own rows: the settings here,
 * the published sites ("setting:sites") in adminSitesRows.
 */
export const adminDocumentsRows: LiveRows = (platform, session, keys) =>
  Effect.map(settingLiveRows(platform, session, keys, PAGE_SETTINGS.documents), (rows) => ({
    ...Object.fromEntries(keys.map((k) => [k, null])),
    ...rows,
  }));
export const adminSitesRows: LiveRows = Effect.fnUntraced(function* (platform: Platform, session: Session, keys: string[], origin: string) {
  yield* platform.directory.users.mustAdmin(whoOf(session));
  const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
  if (SITES in out) out[SITES] = { html: yield* Effect.promise(() => sitesRow(platform, session, origin)), sort: 0 };
  return out;
});
