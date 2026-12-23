// The documents list page (/documents): a person's folders, each with its documents under it, then the documents in
// no folder, latest edit first (server/directory/folders.ts). Every row has an icon before its name.

import * as Effect from "effect/Effect";
import type { Listed, LiveRow, LiveRows, Session } from "../platform.ts";
import { type AccessRequest, type Directory, type Folder, folderKey, givenBy, type ListView, organizationOf } from "../directory/index.ts";
import type { Role } from "../../document/model/access.ts";
import { colorFor } from "../../shared/author.ts";
import { asset, assetScripts } from "./assets.ts";
import { appPage, ICON, link, withEdit } from "./chrome.ts";
import { homeButton, pageBars } from "./bars.ts";
import { esc } from "../../shared/html.ts";
import { NEW_DOC_STYLE, newDocButton, newDocDialog, PLUS, TEMPLATES, templateById } from "./templates.ts";
import { scratchMakeTip } from "./scratch.ts";
import { inlineScript, inlineStyle } from "./inline.ts";
import { andList, plural, timeAgo } from "../../shared/time.ts";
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
/** A line of a Shared cell's card: a face or an icon, a name and what they may do. */
const line = (icon: string, who: string, role: Role) =>
  `<span class="pr">${icon}<span class="pn">${who}</span><span class="pl">${CAN[role]}</span></span>`;
type Pictures = Record<string, string>;
/** A Shared cell's faces: the first three (two on a narrow cell), and how many more. */
const stackOf = (people: { login: string; role: Role }[], pictures: Pictures) =>
  people
    .slice(0, 3)
    .map((p, i) => face(p.login, pictures[p.login], `${p.role == "owner" ? " owner" : ""}${i == 2 ? " w3" : ""}`))
    .join("") +
  (people.length > 3 ? `<span class="more wid">+${people.length - 3}</span>` : "") +
  (people.length > 2 ? `<span class="more nar">+${people.length - 2}</span>` : "");
/** Its card's people: the first four, each with what they may do, and how many more. */
const cardOf = (people: { login: string; role: Role }[], pictures: Pictures) =>
  people
    .slice(0, 4)
    .map((p) => line(face(p.login, pictures[p.login]), esc(p.login), p.role))
    .join("") + (people.length > 4 ? `<span class="pop-more">and ${people.length - 4} more · ${people.length} people</span>` : "");
/** Someone's line in a list of who has a document or a folder: their face, their name and what they may do. */
const person = (login: string, picture: string | undefined, role: Role, you = "") =>
  `<div role="listitem"><span class="face" aria-hidden="true">${esc(login.charAt(0))}${
    picture ? `<img src="${esc(picture)}" alt="" draggable="false" referrerpolicy="no-referrer" data-erga-fallback>` : ""
  }</span><span class="who">${esc(login)}${you}</span><span class="fixed">${CAN[role]}</span></div>`;

/**
 * What the Shared cells draw that their rows don't carry: what the server calls the share with everyone (the
 * organization's name where it has one, organizationOf), and the pictures of the people that the rows name.
 */
export interface Faces {
  everyone: string | null;
  pictures: Record<string, string>;
}
/** They, for the rows of `docs` and `folders`: each read only when a row has such a share, and no picture of anyone that no row names. */
export const facesOf = async (dir: Directory, docs: Listed[], folders: Folder[] = []): Promise<Faces> => {
  const named = [
    ...docs.flatMap((d) => d.shares.people.map((p) => p.login)),
    ...folders.flatMap((f) => (f.people.length ? [f.owner, ...f.people.map((p) => p.login)] : [])),
  ];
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
function sharedCell(session: Session, d: Listed, faces: Faces, folder: Folder | null): string {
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
  const close = `${shares ? "" : `<template>${whoHas(session, d, faces, folder)}</template>`}</button>`;
  if (mine && !people.length && !all && !link)
    return `${open} aria-label="Private: only you. Share ${esc(d.title)}"><span class="sh-add">${ICON.share}Share</span>${close}`;
  const others = people.filter((p) => p.role != "owner").map((p) => esc(p.login));
  const said = [
    ...(mine ? [] : [`owned by ${esc(d.owner)}`]),
    ...(others.length > 3
      ? [`${mine ? "" : "shared with "}${others.length} people, including ${andList(others.slice(0, 3))}`]
      : others.length
        ? [`${mine ? "" : "shared with "}${andList(others)}`]
        : []),
    ...(all ? [`${everyoneName.charAt(0).toLowerCase()}${everyoneName.slice(1)} ${can(all)}`] : []),
    ...(link ? [`anyone with the link ${can(link)}${signedOut ? ", signed in or not" : ""}`] : []),
  ].join(", ");
  const stack = stackOf(people, pictures);
  const card =
    cardOf(people, pictures) +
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
function whoHas(session: Session, d: Listed, { everyone, pictures }: Faces, folder: Folder | null): string {
  const { people, link, signedOut, sharers } = d.shares;
  const all = d.shares.everyone;
  const me = session.login.toLowerCase();
  const byAll = d.held && all == d.role;
  const row = (icon: string, who: string, says: string, role: Role, more = "") =>
    `<div class="share-row"><span class="face${more}" aria-hidden="true">${icon}</span><span class="who">${who}${says ? `<small>${says}</small>` : ""}</span><span class="fixed">${CAN[role]}</span></div>`;
  // In a shared folder (Share's two parts, client/common/share-list.ts): what the document itself gives, then what
  // the folder gives its people, the person among them where the folder alone gives them the document.
  const given = folder?.people.length ? givenBy(folder, d.owner) : [];
  const part = (text: string) => (given.length ? `<h3 class="share-part">${text}</h3>` : "");
  return `${part("On this document")}<div class="people" role="list" aria-label="People with access">${people.map((p) => person(p.login, pictures[p.login], p.role)).join("")}${
    byAll || (d.via && given.length) ? "" : person(me, session.avatar, d.own ?? d.role, "<small>you</small>")
  }</div>${
    given.length
      ? `${part(`From the folder “${esc(folder!.name)}”`)}<div class="people given" role="list" aria-label="People who have it from the folder ${esc(folder!.name)}">${given
          .map((p) =>
            person(p.login, p.login == me ? session.avatar : pictures[p.login], p.role, p.login == me ? "<small>you</small>" : "")
          )
          .join("")}</div>`
      : ""
  }${all ? row(ICON.org, everyone ? `Everyone in ${esc(everyone)}` : "Everyone on this server", byAll ? "Including you" : "", all) : ""}${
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

const svg = (inside: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${inside}</svg>`;
const FOLDER = svg(
  `<path d="M3.75 7a1.5 1.5 0 0 1 1.5-1.5h3.9l2 2.25h7.6a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5H5.25a1.5 1.5 0 0 1-1.5-1.5Z"/>`
);
// (Open: the pages tree's, client/pages/pages-tree-style.ts, as the closed one is.)
const FOLDER_OPEN = svg(
  `<path d="M3.75 17.25V7a1.5 1.5 0 0 1 1.5-1.5h3.9l2 2.25h6.6a1.5 1.5 0 0 1 1.5 1.5v1.5"/><path d="M3.9 18.1 6.4 11.6a1.5 1.5 0 0 1 1.4-.95h12.1a1 1 0 0 1 .93 1.36l-2.3 5.9a1.5 1.5 0 0 1-1.4.95H5.25a1.4 1.4 0 0 1-1.35-.76Z"/>`
);
const MOVE = svg(
  `<path d="M3.75 7a1.5 1.5 0 0 1 1.5-1.5h3.9l2 2.25h7.6a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5H5.25a1.5 1.5 0 0 1-1.5-1.5Z"/><path d="M9 13.25h6M12.75 11l2.25 2.25-2.25 2.25"/>`
);
const LEAVE = svg(`<path d="M13.5 5.5h4a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1h-4M10 8.5 6.5 12l3.5 3.5M6.5 12H15"/>`);

/**
 * A row's icon, before its name: the document's own (its page's icon: a file of it, or a picture written into its
 * head; shared/page-head.ts, ownIcon), else the drawing of the built-in template it was made from, else the Document's.
 * Its label is its type. (Its own, if it doesn't load: the drawing under it.)
 */
function kindIcon(d: Listed): string {
  if (d.owner == HOME_OWNER) return `<span class="kind" role="img" aria-label="Homepage">${ICON.home}</span>`;
  const t = templateById(d.starterTemplate) ?? TEMPLATES[0]!;
  // (A file's path is a URL's already: ownIcon.)
  const own = d.icon ? (/^data:/i.test(d.icon) ? d.icon : `/d/${d.id}/doc/${d.icon}`) : null;
  return `<span class="kind${own ? " own" : ""}" role="img" aria-label="${esc(t.name)}" data-tip="${own ? "Its own icon" : esc(t.name)}">${svg(t.icon)}${
    own ? `<img src="${esc(own)}" alt="" loading="lazy" draggable="false" data-erga-fallback>` : ""
  }</span>`;
}

// A row's place on /documents (data-sort, by its text: client/common/live-rows.ts): the Folders heading, each folder
// by its name with its documents under it, the Documents heading, then the documents in no folder; documents by their
// latest edit. (The other lists have no folders: the latest edit first, as a number.)
const latest = (modified: number) => String(9e15 - modified).padStart(16, "0");
const folderSort = (f: Folder) => `1 ${folderKey(f)}`;
const docSort = (d: Listed, view: ListView, folder: Folder | null) =>
  view != "documents" ? d.modified : folder ? `${folderSort(folder)}\t${latest(d.modified)}` : `3 ${latest(d.modified)}`;
const part = (key: "folders" | "documents", sort: number, name: string, shown: boolean) =>
  `  <li class="group" data-live="part:${key}" data-sort="${sort}"${shown ? "" : " hidden"}><h2>${name}</h2></li>`;

/**
 * A folder's row: it opens and closes by its name and its chevron, as a document's pages do; its documents are the
 * rows under it (client/common/doc-folders.ts shows them, and writes how many they are and their latest edit). Its
 * Shared cell is Share for its owner, and "Who has" for someone it is shared with. `data-others`: who else has what
 * is in it, for the question before a move into it or out of it.
 */
export function folderRow(session: Session, f: Folder, { pictures }: Faces): string {
  const mine = f.role == "owner",
    me = session.login.toLowerCase(),
    name = esc(f.name);
  const others = [...(mine ? [] : [f.owner]), ...f.people.map((p) => p.login).filter((l) => l != me)];
  const all = [...(mine ? [] : [{ login: f.owner, role: "owner" as Role }]), ...f.people.filter((p) => p.login != me)];
  const line = (login: string, role: Role) =>
    person(login, login == me ? session.avatar : pictures[login], role, login == me ? "<small>you</small>" : "");
  const stack = `<span class="stack">${stackOf(all, pictures)}</span><span class="slot"></span><span class="slot"></span><span class="pop" role="tooltip">${cardOf(all, pictures)}${
    mine ? "" : `<span class="pop-foot">You <b>${can(f.role as Role)}</b></span>`
  }</span>`;
  const cell = !mine
    ? `<button type="button" class="sh who" data-heading="Who has the folder “${name}”" aria-label="The folder is ${esc(f.owner)}’s. You ${can(f.role as Role)}. See who has it.">${stack}<template><div class="people" role="list" aria-label="People the folder is shared with">${line(f.owner, "owner")}${f.people
        .map((p) => line(p.login, p.role))
        .join("")}</div><p class="locked">Only ${esc(f.owner)} can change who this folder is shared with.</p></template></button>`
    : f.people.length
      ? `<button type="button" class="sh share-folder" aria-label="Shared with ${andList(f.people.map((p) => esc(p.login)))}. Open Share for the folder ${name}.">${stack}</button>`
      : `<button type="button" class="sh share-folder private" aria-label="Private: only you. Share the folder ${name}"><span class="sh-add">${ICON.share}Share</span></button>`;
  return `  <li class="folder" data-live="folder:${esc(f.id)}" data-sort="${esc(folderSort(f))}" data-folder="${esc(f.id)}" data-name="${name}" data-role="${f.role}" data-others="${esc(JSON.stringify(others))}" data-people="${esc(JSON.stringify(f.people.map((p) => [p.login, p.role])))}">
    <div class="name"><button type="button" class="twist" aria-expanded="false" tabindex="-1" aria-hidden="true">${ICON.chevron}</button><button type="button" class="doc" aria-expanded="false"><span class="kind" aria-hidden="true">${FOLDER}${FOLDER_OPEN}</span><span class="title">${name}</span></button><span class="note">${mine ? "" : `${esc(f.owner)}’s · `}<span class="n"></span></span></div>
    ${cell}
    <time></time>
    <div class="acts">${
      mine
        ? `<button type="button" class="act rename" aria-label="Rename the folder ${name}" data-tip="Rename">${ICON.edit}</button><button type="button" class="act delete" aria-label="Delete the folder ${name}" data-tip="Delete folder">${ICON.delete}</button>`
        : `<button type="button" class="act leave" aria-label="Leave the folder ${name}" data-tip="Leave folder">${LEAVE}</button>`
    }</div>
  </li>`;
}

/**
 * One document's row on the list: the full page's, and the one an open list fetches when the row changes
 * (server/news/: data-live is its key, data-sort its place). `folder`: the folder it shows in (Listed.folder); its
 * row is closed until the page's script opens its folder.
 */
export function docRow(
  session: Session,
  d: Listed,
  now: number,
  hours: number | null,
  view: ListView,
  faces: Faces,
  folder: Folder | null = null
): string {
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
  // On /documents: Move to a folder, and the row drags to one (client/common/doc-folders.ts). Not the homepage.
  const files = view == "documents" && d.owner != HOME_OWNER;
  const file = files
    ? `<button type="button" class="act file" aria-haspopup="menu" aria-expanded="false" aria-label="Move ${esc(d.title)} to a folder" data-tip="Move to a folder">${MOVE}</button>`
    : "";
  const within = folder ? ` class="in shut" data-in="${esc(folder.id)}" data-find="${esc(folder.name)}"` : "";
  // The whole row opens the document (the link stretches over it); its buttons sit on top.
  // (data-kind: whose it is, for All, Mine and Shared with me; the homepage is neither.)
  return `  <li data-live="doc:${esc(d.id)}" data-sort="${esc(String(docSort(d, view, folder)))}"${within}${d.owner == HOME_OWNER ? "" : ` data-kind="${mine ? "mine" : "shared"}"`}${
    files
      ? ` data-id="${esc(d.id)}" data-title="${esc(d.title)}" data-owner="${esc(d.owner)}"${d.via ? " data-via" : ""} draggable="true"`
      : ""
  }>
    <div class="name">${twist}<a class="doc" href="${esc(withEdit(link(addressOf(d), session)))}" draggable="false">${kindIcon(d)}<span class="title">${esc(d.title)}</span></a>${note}</div>
    ${sharedCell(session, d, faces, folder?.people.length ? folder : null)}
    <time datetime="${when}">${timeAgo(d.modified, now, "en-US", "UTC")}</time>
    <div class="acts">${file}${move}${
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
  off: readonly string[] = [],
  /** The person's folders, their own and those shared with them: on /documents only. */
  folders: Folder[] = []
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
  const byId = new Map(folders.map((f) => [f.id, f]));
  const folderOf = (d: Listed) => (d.folder ? (byId.get(d.folder) ?? null) : null);
  // (In the order of their data-sort, as a row that comes in later finds its place.)
  const key = (d: Listed) => String(docSort(d, view, folderOf(d)));
  const sorted = view == "documents" ? docs.map((d) => [key(d), d] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) : [];
  const row = (d: Listed) => docRow(session, d, now, hours, view, faces, folderOf(d));
  const rows =
    view != "documents"
      ? docs.map(row).join("\n")
      : [
          part("folders", 0, "Folders", folders.length > 0),
          ...folders.flatMap((f) => [folderRow(session, f, faces), ...sorted.filter(([, d]) => d.folder == f.id).map(([, d]) => row(d))]),
          part("documents", 2, "Documents", folders.length > 0 && docs.some((d) => !folderOf(d))),
          ...sorted.filter(([, d]) => !folderOf(d)).map(([, d]) => row(d)),
        ].join("\n");
  const any = docs.length > 0 || folders.length > 0;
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
  return appPage(
    title,
    inlineStyle("documents") + inlineStyle("scratch"),
    `${pageBars(session, { documents: homeButton(link(HOME_ADDRESS, session)) })}${NEW_DOC_STYLE}${newDocDialog((path) => link(path, session), off, session.login)}${inlineScript("new-doc")}<main>
  <header>
    <div><div class="heading"><h1>${title}</h1>${others.map(([to, label]) => `<a class="other-list" href="${esc(link(to, session))}">${label}</a>`).join("")}</div><p class="sub" id="documents-count"${docs.length ? "" : " hidden"}>${count}</p></div>
    <div class="make">
      <div class="make-buttons"><input type="search" class="input find" placeholder="Find" aria-label="Find documents by title, address or folder" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false"${docs.length ? "" : " hidden"}>${newDocButton("pill", "New")}<a class="pill scratch erga-scratch-tip" href="${esc(link("/scratch", session))}" draggable="false" data-tip="${esc(scratchMakeTip(hours))}" aria-description="${esc(scratchMakeTip(hours))}">${PLUS}Scratch</a>${
        view == "documents" ? `<button type="button" class="pill new-folder" aria-label="New folder">${PLUS}Folder</button>` : ""
      }</div>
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
  <div class="labels" aria-hidden="true"${any ? "" : " hidden"}><span>Name</span><span>Shared</span><span>Edited</span><span></span></div>
  <ol class="rows" ${view == "documents" ? 'data-live-kind="doc folder" data-live-order="asc" data-live-view="documents"' : `data-live-kind="doc" data-live-view="documents-${view}"`} data-live-at="${now}"${any ? "" : " hidden"}>\n${rows}\n  </ol>${
    view == "documents" ? `\n  <p class="out-drop" aria-hidden="true">Drop here to take it out of its folder</p>` : ""
  }
  <p class="empty"${any ? " hidden" : ""}>${empty}</p>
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
<dialog id="share-folder" aria-labelledby="share-folder-title" data-me="${esc(session.login.toLowerCase())}">
  <h2 id="share-folder-title">Share</h2>
  <form class="add">
    <div class="field"><input name="who" placeholder="Username or email" aria-label="Username or email to share the folder with" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore autocapitalize="off" spellcheck="false" required></div>
    <select name="role" aria-label="Their role"><option value="editor">Can edit</option><option value="commenter">Can comment</option><option value="viewer">Can view</option></select>
    <button class="primary">Add</button>
  </form>
  <ul class="people" aria-label="People the folder is shared with"></ul>
  <p class="locked">Each person here sees this folder on their Documents and gets every document in it, for as long as it is there. A document’s own sharing stays as it is, beside the folder’s.</p>
  <p class="hint" role="status"></p>
  <div class="buttons"><span></span><button type="button" class="primary done">Done</button></div>
</dialog>
<dialog id="who-has" aria-labelledby="who-has-title">
  <h2 id="who-has-title">Who has</h2>
  <div class="who-has"></div>
  <p class="hint" role="status"></p>
  <div class="buttons"><button type="button" class="copy">Copy doc link</button><button type="button" class="primary done">Done</button></div>
</dialog>
${inlineScript("documents", { close: ICON.close, tree: asset("pages-tree.js"), query: session.as ? `?user=${encodeURIComponent(session.as)}` : "", editor: assetScripts("page.js"), folder: FOLDER + FOLDER_OPEN })}`
  );
}

/**
 * The rows of /documents (or of the list `view`: /documents/archived, /documents/scratch) that `keys` name ("doc:<id>";
 * on /documents a folder's too, "folder:<id>"), as the person's list has them now (null: off it: archived or back,
 * saved, deleted; a folder that is deleted, or shared with them no more), for an open list (server/news/).
 */
export const documentsRows =
  (view: ListView): LiveRows =>
  (platform, session, keys) =>
    Effect.promise(async () => {
      const ids = keys.filter((k) => k.startsWith("doc:")).map((k) => k.slice("doc:".length));
      const [docs, hours, folders] = await Promise.all([
        platform.docs.list(session.login, { ids, view }),
        platform.directory.config.get("delete_docs_after_hours"),
        view == "documents" ? platform.directory.folders.list(session.login) : [],
      ]);
      const asked = folders.filter((f) => keys.includes(`folder:${f.id}`));
      // (A document's row names its shared folder's people too.)
      const shown = folders.filter((f) => asked.includes(f) || docs.some((d) => d.folder == f.id));
      const faces = await facesOf(platform.directory, docs, shown);
      const now = Date.now();
      const out: Record<string, LiveRow> = Object.fromEntries(keys.map((k) => [k, null]));
      for (const f of asked) out[`folder:${f.id}`] = { html: folderRow(session, f, faces), sort: folderSort(f) };
      for (const d of docs) {
        const folder = folders.find((f) => f.id == d.folder) ?? null;
        out[`doc:${d.id}`] = { html: docRow(session, d, now, hours, view, faces, folder), sort: docSort(d, view, folder) };
      }
      return out;
    });
