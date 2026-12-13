// The documents list page (/documents): a person's documents, latest edit first.

import type { Listed, LiveRow, LiveRows, Session } from "../platform.ts";
import { type AccessRequest, type Directory, type ListView, organizationOf } from "../directory/index.ts";
import type { Role } from "../../document/model/access.ts";
import { colorFor } from "../../shared/author.ts";
import { asset, assetScripts } from "./assets.ts";
import { appPage, ICON, link, withEdit } from "./chrome.ts";
import { homeButton, pageBars } from "./bars.ts";
import { esc } from "../../shared/html.ts";
import { NEW_DOC_STYLE, newDocButton, newDocDialog, PLUS } from "./templates.ts";
import { scratchMakeTip } from "./scratch.ts";
import { inlineScript, inlineStyle } from "./inline.ts";
import { plural, timeAgo } from "../../shared/time.ts";
import { addressOf, HOME_ADDRESS, HOME_OWNER } from "../../document/model/names.ts";

const CAN: Record<Role, string> = { owner: "Owner", editor: "Can edit", commenter: "Can comment", viewer: "Can view" };
const can = (role: Role) => CAN[role].toLowerCase();
/**
 * A person's face, as the editor's presence stack has it: their picture on their initial in their colour
 * (shared/author.ts), which shows where they have none or it doesn't load (client/common/img-fallback.ts).
 */
const face = (login: string, picture: string | undefined, more = "") =>
  `<span class="f${more}" style="--c:${colorFor(login)}">${esc(login.charAt(0).toUpperCase())}${
    picture ? `<img src="${esc(picture)}" alt="" loading="lazy" draggable="false" referrerpolicy="no-referrer" data-erga-fallback>` : ""
  }</span>`;
/** "a", "a and b", "a, b and c". */
const names = (all: string[]) => (all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`);

/**
 * What the Shared cells draw that their rows don't carry: what the server calls the share with everyone (the
 * organization's name where it has one, organizationOf), and the pictures of the people that the rows name.
 */
export interface Faces {
  everyone: string | null;
  pictures: Record<string, string>;
}
/** They, for the rows of `docs`: each read only when a row has such a share, and no picture of anyone that no row names. */
export const facesOf = async (dir: Directory, docs: Listed[]): Promise<Faces> => {
  const named = docs.flatMap((d) => d.shares.people.map((p) => p.login));
  return {
    everyone: docs.some((d) => d.shares.everyone) ? ((await organizationOf(dir))?.name ?? null) : null,
    pictures: named.length ? await dir.users.avatars(named) : {},
  };
};

/**
 * A row's Shared cell: who can open the document, as far as the person whose list it is may know (Listed.shares), by
 * reach. People: faces, the owner's first and apart on a document that is not theirs, three and then "+N" (two on a
 * phone); never the person themself. Then two fixed places, so each lines up down the list: everyone in the
 * organization, and the share link (a globe where it opens for people who are not signed in), each with the mark of
 * its role (none: can view). Hover or focus shows each with their role (the card); a screen reader hears the same as
 * one sentence. The cell is a button: Share, for who may share the document (an empty one of their own offers it);
 * for anyone else "Who has", the same read only (whoHas), which comes with the cell.
 */
function sharedCell(session: Session, d: Listed, faces: Faces): string {
  if (d.owner == HOME_OWNER) return `<div class="sh"></div>`;
  const { everyone, pictures } = faces;
  const mine = d.role == "owner";
  const { people, link, signedOut } = d.shares;
  const shares = d.shares.sharers == "you";
  const all = d.shares.everyone;
  const everyoneName = everyone ? `Everyone in ${esc(everyone)}` : "Everyone on this server";
  const mark = (role: Role) =>
    role == "editor" ? `<span class="rm">${ICON.edit}</span>` : role == "commenter" ? `<span class="rm">${ICON.comment}</span>` : "";
  const linkIcon = `<span class="g ${signedOut ? "pub" : "link"}">${signedOut ? ICON.globe : ICON.link}`;
  const open = `<button type="button" class="sh ${shares ? "share" : "who"}${mine && !people.length && !all && !link ? " private" : ""}" data-id="${esc(d.id)}" data-title="${esc(d.title)}" data-address="${esc(addressOf(d))}"`;
  const close = `${shares ? "" : `<template>${whoHas(session, d, faces)}</template>`}</button>`;
  if (mine && !people.length && !all && !link)
    return `${open} aria-label="Private: only you. Share ${esc(d.title)}"><span class="sh-add">${ICON.share}Share</span>${close}`;
  const others = people.filter((p) => p.role != "owner").map((p) => esc(p.login));
  const said = [
    ...(mine ? [] : [`owned by ${esc(d.owner)}`]),
    ...(others.length > 3
      ? [`${mine ? "" : "shared with "}${others.length} people, including ${names(others.slice(0, 3))}`]
      : others.length
        ? [`${mine ? "" : "shared with "}${names(others)}`]
        : []),
    ...(all ? [`${everyoneName.charAt(0).toLowerCase()}${everyoneName.slice(1)} ${can(all)}`] : []),
    ...(link ? [`anyone with the link ${can(link)}${signedOut ? ", signed in or not" : ""}`] : []),
  ].join(", ");
  const stack =
    people
      .slice(0, 3)
      .map((p, i) => face(p.login, pictures[p.login], `${p.role == "owner" ? " owner" : ""}${i == 2 ? " w3" : ""}`))
      .join("") +
    (people.length > 3 ? `<span class="more wid">+${people.length - 3}</span>` : "") +
    (people.length > 2 ? `<span class="more nar">+${people.length - 2}</span>` : "");
  const line = (icon: string, who: string, role: Role) =>
    `<span class="pr">${icon}<span class="pn">${who}</span><span class="pl">${CAN[role]}</span></span>`;
  const card =
    people
      .slice(0, 4)
      .map((p) => line(face(p.login, pictures[p.login]), esc(p.login), p.role))
      .join("") +
    (people.length > 4 ? `<span class="pop-more">and ${people.length - 4} more · ${people.length} people</span>` : "") +
    (all ? line(`<span class="g org">${ICON.org}</span>`, everyoneName, all) : "") +
    (link ? line(`${linkIcon}</span>`, "Anyone with the link", link) : "") +
    (mine
      ? signedOut
        ? `<span class="pop-foot">No sign-in needed to view</span>`
        : ""
      : `<span class="pop-foot">You <b>${can(d.role)}</b></span>`);
  const does = shares ? `Open Share for ${esc(d.title)}` : "See who has access";
  return `${open} aria-label="Sharing: ${said}. ${mine ? "" : `You ${can(d.role)}. `}${does}." aria-describedby="who-${esc(d.id)}">
      <span class="stack">${stack}</span>
      <span class="slot">${all ? `<span class="g org">${ICON.org}${mark(all)}</span>` : ""}</span>
      <span class="slot">${link ? `${linkIcon}${mark(link)}</span>` : ""}</span>
      <span class="pop" role="tooltip" id="who-${esc(d.id)}">${card}</span>
    ${close}`;
}

/**
 * "Who has" a document, for someone who may not share it: the Share dialog's rows with nothing to change. Its owner;
 * the person themself with what they may do (under everyone's row instead, where that share is what gives it); then
 * everyone's role and the link's, and who may change them. No more than their row says (Listed.shares). (Its people
 * are no <li>: a row of the list is the one <li> that has it.)
 */
function whoHas(session: Session, d: Listed, { everyone, pictures }: Faces): string {
  const { people, link, signedOut, sharers } = d.shares;
  const all = d.shares.everyone;
  const me = session.login.toLowerCase();
  const byAll = d.held && all == d.role;
  const person = (login: string, picture: string | undefined, role: Role, you = "") =>
    `<div role="listitem"><span class="face" aria-hidden="true">${esc(login.charAt(0))}${
      picture ? `<img src="${esc(picture)}" alt="" draggable="false" referrerpolicy="no-referrer" data-erga-fallback>` : ""
    }</span><span class="who">${esc(login)}${you}</span><span class="fixed">${CAN[role]}</span></div>`;
  const row = (icon: string, who: string, says: string, role: Role, more = "") =>
    `<div class="share-row"><span class="face${more}" aria-hidden="true">${icon}</span><span class="who">${who}${says ? `<small>${says}</small>` : ""}</span><span class="fixed">${CAN[role]}</span></div>`;
  return `<div class="people" role="list" aria-label="People with access">${people.map((p) => person(p.login, pictures[p.login], p.role)).join("")}${
    byAll ? "" : person(me, session.avatar, d.role, "<small>you</small>")
  }</div>${all ? row(ICON.org, everyone ? `Everyone in ${esc(everyone)}` : "Everyone on this server", byAll ? "Including you" : "", all) : ""}${
    link
      ? row(
          signedOut ? ICON.globe : ICON.link,
          "Anyone with the link",
          signedOut ? "Signed in or not; people who aren’t signed in can view" : "Must sign in to this server",
          link,
          " link"
        )
      : ""
  }<p class="locked">Only ${esc(d.owner)}${sharers == "editors" ? ", and editors it is shared with by name," : ""} can change who has access.</p>`;
}

/**
 * One document's row on the list: the full page's, and the one an open list fetches when the row changes
 * (server/news/: data-live is its key, data-sort its place, the latest edit first).
 */
export function docRow(session: Session, d: Listed, now: number, hours: number | null, view: ListView, faces: Faces): string {
  const left = d.expires != null ? Math.max(1, Math.ceil((d.expires - now) / 3600000)) : null;
  const mine = d.role == "owner";
  const note =
    d.owner == HOME_OWNER
      ? `<span class="note" title="The default homepage (/_home): every admin may edit it">Homepage</span>`
      : !mine
        ? // (Someone else's: who owns it and what you may do is in its Shared cell.)
          ""
        : d.path != null
          ? `<span class="note" title="${esc(d.path)}">On disk</span>`
          : left != null && view == "scratch"
            ? `<span class="note" title="${esc(scratchMakeTip(hours))}">Deleted in ${left}h</span>`
            : left != null
              ? `<span class="note" title="${hours == null ? "Made when unedited documents were deleted: it still goes unless someone edits it" : `A document nobody edits is deleted ${hours} hours after it's made`}">Unedited · deleted in ${left}h</span>`
              : "";
  const when = new Date(d.modified).toISOString();
  // One opened from disk only comes off the list: its files stay where they are.
  const [remove, label] =
    d.path != null ? ["Remove from the list", `Remove ${esc(d.title)} from the list`] : ["Delete", `Delete ${esc(d.title)}`];
  // A row with more than one page opens to them (the chevron); one with one page has none (one not counted yet has it).
  const twist =
    d.pages == 1
      ? `<span class="twist none" aria-hidden="true"></span>`
      : `<button type="button" class="twist" aria-expanded="false" aria-controls="pages-${esc(d.id)}" aria-label="Pages of ${esc(d.title)}" data-tip="Pages" data-id="${esc(d.id)}" data-base="${esc(addressOf(d))}" data-title="${esc(d.title)}"${d.role == "owner" || d.role == "editor" ? " data-edit" : ""}>${ICON.chevron}</button>`;
  // Archive (Unarchive on /documents/archived): each person's own, on their permission; the default homepage has none of
  // theirs, nor a document that is here with no permission of theirs (Listed.held).
  // On /documents/scratch, Save in its place (save_document): only the person's own are there. Each takes the row off
  // the list it is on.
  const [op, tip, icon] =
    view == "scratch"
      ? ["save_document", "Save", ICON.save]
      : view == "archived"
        ? ["unarchive_document", "Unarchive", ICON.unarchive]
        : ["archive_document", "Archive", ICON.archive];
  const move =
    d.owner == HOME_OWNER || d.held
      ? ""
      : `<button type="button" class="act move" aria-label="${tip} ${esc(d.title)}" data-tip="${tip}" data-op="${op}" data-id="${esc(d.id)}">${icon}</button>`;
  // The whole row opens the document (the link stretches over it); its buttons sit on top.
  // (data-kind: whose it is, for All, Mine and Shared with me; the homepage is neither.)
  return `  <li data-live="doc:${esc(d.id)}" data-sort="${d.modified}"${d.owner == HOME_OWNER ? "" : ` data-kind="${mine ? "mine" : "shared"}"`}>
    <div class="name">${twist}<a class="doc" href="${esc(withEdit(link(addressOf(d), session)))}"><span class="title">${esc(d.title)}</span></a>${note}</div>
    ${sharedCell(session, d, faces)}
    <time datetime="${when}">${timeAgo(d.modified, now, "en-US", "UTC")}</time>
    <div class="acts">${move}${
      mine
        ? `<form data-title="${esc(d.title)}"${d.path != null ? " data-disk" : ""}><input type="hidden" name="id" value="${esc(d.id)}"><button class="act delete" aria-label="${label}" data-tip="${remove}">${ICON.delete}</button></form>`
        : ""
    }</div>
  </li>`;
}

/**
 * The documents view: yours and those shared with you, with new, open, archive, share and delete; or, by `view`, those
 * you archived (/documents/archived), the same rows with Unarchive, or your scratch ones (/documents/scratch), with Save.
 * The heading of /documents links to the other lists, and theirs back to it.
 */
export function documentsPage(
  session: Session,
  docs: Listed[],
  now: number,
  hours: number | null,
  view: ListView = "documents",
  /** The requests for access to the person's documents that wait for an answer (server/directory/requests.ts). */
  asks: AccessRequest[] = [],
  faces: Faces = { everyone: null, pictures: {} },
  /** The built-in templates an admin took off the standard list (the setting templates_off): New's dialog leaves them out. */
  off: readonly string[] = []
): string {
  // Each request: who asks, for which document, and the owner's two answers (client/inline/documents.ts: share_document).
  const asking = asks.length
    ? `<ul class="asks" aria-label="Requests for access">${asks
        .map(
          (r) =>
            `<li data-doc="${esc(r.doc)}" data-login="${esc(r.login)}"><span><b>${esc(r.login)}</b> asks for access to <a href="${esc(link(`/d/${r.doc}`, session))}">${esc(r.title)}</a></span><button type="button" class="share">Share</button><button type="button" class="decline">Decline</button></li>`
        )
        .join("")}</ul>`
    : "";
  const rows = docs.map((d) => docRow(session, d, now, hours, view, faces)).join("\n");
  const count = plural(docs.length, "document");
  const [title, empty] =
    view == "scratch"
      ? [
          "Scratch",
          `No scratch documents. A scratch document is off your list${hours == null ? " until you save it" : `, and deleted after ${hours} hours unless you save it`}.`,
        ]
      : view == "archived"
        ? ["Archived", "No archived documents. A document you archive leaves your list and waits here."]
        : ["Documents", "No documents yet."];
  const others =
    view == "documents"
      ? [
          ["/documents/archived", "Archived"],
          ["/documents/scratch", "Scratch"],
        ]
      : [["/documents", "Documents"]];
  const trail = view == "documents" ? [{ label: title }] : [{ label: "Documents", href: "/documents" }, { label: title }];
  return appPage(
    title,
    inlineStyle("documents") + inlineStyle("scratch"),
    `${pageBars(session, trail, { documents: homeButton(link(HOME_ADDRESS, session)) })}${NEW_DOC_STYLE}${newDocDialog((path) => link(path, session), off, session.login)}${inlineScript("new-doc")}<main>
  <header>
    <div><div class="heading"><h1>${title}</h1>${others.map(([to, label]) => `<a class="other-list" href="${esc(link(to, session))}">${label}</a>`).join("")}</div><p class="sub" id="documents-count"${docs.length ? "" : " hidden"}>${count}</p></div>
    <div class="make">
      <div class="make-buttons"><input type="search" class="input find" placeholder="Find" aria-label="Find documents by title or address" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false"${docs.length ? "" : " hidden"}>${newDocButton("pill", "New")}<a class="pill scratch erga-scratch-tip" href="${esc(link("/scratch", session))}" draggable="false" data-tip="${esc(scratchMakeTip(hours))}" aria-description="${esc(scratchMakeTip(hours))}">${PLUS}Scratch</a></div>
    </div>
  </header>
  ${asking}${
    // Whose documents show: all, the person's own, or other people's. (The scratch list has only their own.)
    view == "scratch"
      ? ""
      : `<div class="scope" role="group" aria-label="Filter documents"${docs.length ? "" : " hidden"}>${[
          ["all", "All"],
          ["mine", "Mine"],
          ["shared", "Shared with me"],
        ]
          .map(([scope, label]) => `<button type="button" data-scope="${scope}" aria-pressed="${scope == "all"}">${label}</button>`)
          .join("")}</div>`
  }<p class="none" id="documents-none" role="status" hidden></p>
  <div class="labels" aria-hidden="true"${docs.length ? "" : " hidden"}><span>Name</span><span>Shared</span><span>Edited</span><span></span></div>
  <ol class="rows" data-live-kind="doc" data-live-view="${view == "documents" ? view : `documents-${view}`}" data-live-at="${now}"${docs.length ? "" : " hidden"}>\n${rows}\n  </ol>
  <p class="empty"${docs.length ? " hidden" : ""}>${empty}</p>
</main>
<dialog id="share" aria-labelledby="share-title" data-me="${esc(session.login.toLowerCase())}">
  <h2 id="share-title">Share</h2>
  <form class="add">
    <div class="field"><input name="who" placeholder="Username or email" aria-label="Username or email to share with" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false" required></div>
    <select name="role" aria-label="Their role"><option value="editor">Can edit</option><option value="commenter">Can comment</option><option value="viewer">Can view</option></select>
    <button class="primary">Add</button>
  </form>
  <ul class="people" aria-label="People with access"></ul>
  <div class="share-row" hidden>
    <span class="face" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 20h16M6 20V6a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v14M10 9h1M13 9h1M10 13h1M13 13h1M10 20v-3h4v3"/></svg></span>
    <label class="who" for="share-org"><span></span><small></small></label>
    <select id="share-org"><option value="none">No access</option><option value="viewer">Can view</option><option value="commenter">Can comment</option><option value="editor">Can edit</option></select>
  </div>
  <div class="links"></div>
  <p class="locked" hidden></p>
  <label class="editors" hidden><input type="checkbox" id="share-editors">Editors can share this document with others</label>
  <p class="hint" id="share-hint" role="status"></p>
  <div class="buttons"><button type="button" class="copy">Copy doc link</button><button type="button" class="primary done">Done</button></div>
</dialog>
<dialog id="who-has" aria-labelledby="who-has-title">
  <h2 id="who-has-title">Who has</h2>
  <div class="who-has"></div>
  <p class="hint" role="status"></p>
  <div class="buttons"><button type="button" class="copy">Copy doc link</button><button type="button" class="primary done">Done</button></div>
</dialog>
${inlineScript("documents", { close: ICON.close, tree: asset("pages-tree.js"), query: session.as ? `?user=${encodeURIComponent(session.as)}` : "", editor: assetScripts("page.js") })}`
  );
}

/**
 * The rows of /documents (or of the list `view`: /documents/archived, /documents/scratch) that `keys` name ("doc:<id>"), as the
 * person's list has them now (null: off it: archived or back, saved, deleted), for an open list (server/news/).
 */
export const documentsRows =
  (view: ListView): LiveRows =>
  async (platform, session, keys) => {
    const ids = keys.map((k) => k.slice("doc:".length));
    const [docs, hours] = await Promise.all([
      platform.docs.list(session.login, { ids, view }),
      platform.directory.config.get("delete_docs_after_hours"),
    ]);
    const faces = await facesOf(platform.directory, docs);
    const now = Date.now();
    const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
    for (const d of docs) out[`doc:${d.id}`] = { html: docRow(session, d, now, hours, view, faces), sort: d.modified };
    return out;
  };
