// Who a document is shared with, as a list a person changes: the people and their roles; the organization's row ("*":
// everyone who can sign in to this server, by the organization's name where it has one), only on a server that has an
// organization (one that lets anyone sign in has none, and refuses the share; one kept from before shows there, only
// to take it away: it counts again when sign-in is restricted); "Anyone with the link" (the share link,
// "/s": its role, its address to copy, and Reset link, which makes a new one), only while the server lets users share
// by link; and the form that adds someone. The two rows are independent: each has its own switch of the server's.
// Who may share sees it: the owner, and an editor the document is shared with by name while the owner lets editors
// share (the owner's switch under the rows, which only the owner sees). Anyone else who may edit it sees one line in
// its place: only the owner can share it (ls's access has no `permissions` for them).
// A document in a shared folder (server/directory/folders.ts) has two parts: "On this document", its own shares, which
// are all this list changes; and "From the folder", the people the folder gives it to, read only (the folder's own
// Share changes them), with the button that takes the document out of the folder. Someone in both has the higher of the two while the document is in the folder.
// Each change is saved as it's made (the operation share_document, as an agent's is; ls reads the list), and shows
// before the server answers. Two pages have it, each with its own elements and look: the documents list's Share dialog
// (client/inline/documents.ts) and the editor's Share card (client/shell/sharing.ts).

import type { ToolArgs, ToolResult } from "../../contracts/tools/index";
import { safeAvatar } from "../../shared/avatars";
import { andList } from "../../shared/time";
import { lsAtMount, runTool } from "./tools";

/** Who a document is shared with: ls's `access`, and share_document's answer. */
type Shared = NonNullable<ToolResult<"ls">["access"]>;

export interface ShareList {
  /** The document it shows now (its id): a page with one list for many documents changes it. */
  doc(): string;
  /** Who looks at it: their row says "you". */
  me(): string | undefined;
  /**
   * The people's list, the form that adds one (its fields: `who`, `role`), the organization's row (hidden where the
   * server has none), its menu, its name and the line under it, where the share link's row goes, and the status line.
   */
  people: HTMLElement;
  add: HTMLFormElement;
  orgRow: HTMLElement;
  org: HTMLSelectElement;
  orgName: HTMLElement;
  orgSays: HTMLElement;
  links: HTMLElement;
  status: HTMLElement;
  /** The line someone who may not share it sees in place of the form, the list and the rows. */
  locked: HTMLElement;
  /** The owner's switch, whether its editors may share it too: in a label, which only the owner sees. */
  editors: HTMLInputElement;
  /** Whether the person sees the list now: an answer that comes while they don't is kept, not drawn. */
  shown(): boolean;
  /** Opens the Share of a folder of the person's own (its id), on a page that has it: "Change in the folder". */
  toFolder?(id: string): void;
  /** The page's look: the classes of a row, of the share link's row and of its role menu, its Remove button, and a face's colour (none: the style's). */
  look: { row: string; link: string; role: string; remove: { className: string; innerHTML: string }; color?(login: string): string };
}

export const ROLES = [
  ["editor", "Can edit"],
  ["commenter", "Can comment"],
  ["viewer", "Can view"],
];
const LOADING = "Loading…";
const LINK_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.07 0l2.12-2.12a5 5 0 0 0-7.07-7.07L10.7 5.22"/><path d="M14 11a5 5 0 0 0-7.07 0l-2.12 2.12a5 5 0 0 0 7.07 7.07l1.41-1.41"/></svg>';
/** What the share link's row says under its name: who opens it, by its role. (Signed out: once the server lets them, 2c.) */
const linkSays = (role: string, signedOut: boolean) =>
  role == "none"
    ? "Off"
    : !signedOut
      ? "Must sign in to this server · requires the share link"
      : role == "viewer"
        ? "Linkholders can view without signing in"
        : `Signed-out visitors can view; sign in to ${role == "editor" ? "edit" : "comment"}`;

/** Why someone who edits it does not share it (the server's words: server/directory/model.ts, noShare). */
const OWNER_ONLY = "Only the owner can share this document.";
const NOT_BY_NAME = "Only the owner, and an editor this document is shared with by name, can share it.";
/** The organization's row's name: by the organization's name, where the server has one (server/directory/sharee.ts). */
const orgName = (name?: string | null) => (name ? `Everyone in ${name}` : "Everyone on this server");
/** What it says under its name, by its role. Signed in only: signed out, it opens for nobody (server/directory/directory.ts). */
const KEPT = "Not in use while anyone can sign in. It counts again when sign-in is restricted.";
const orgSays = (role: string) =>
  role == "none"
    ? "Off"
    : `Everyone who can sign in to this server can ${role == "editor" ? "edit" : role == "commenter" ? "comment" : "view"}, at the document's address`;

export function shareList(o: ShareList) {
  /** The last answer, and the document it is of: another document's list starts with none. */
  let kept: { doc: string; shared: Shared } | null = null;
  const last = () => (kept?.doc == o.doc() ? kept.shared : null);
  /** The changes on their way; how many have started or ended; and a read to do again when the last one ends. */
  let saving = 0,
    changes = 0,
    again = false;
  const who = o.add.elements.namedItem("who") as HTMLInputElement;
  /** The status line: what happened, or why not; and the server's offer, an admin's button that does it another way. */
  const tell = (text: string, error = false, offer?: { label: string; take(): void }) => {
    o.status.textContent = text;
    o.status.classList.toggle("error", error);
    if (!offer) return;
    const b = el("button", { type: "button", className: "text-btn offer", textContent: offer.label });
    b.addEventListener("click", offer.take);
    o.status.append(b);
  };
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown>, label?: string): HTMLElementTagNameMap[K] => {
    const e = Object.assign(document.createElement(tag), props);
    if (label) e.setAttribute("aria-label", label);
    return e;
  };
  // The share link's row, its box (the link, Copy link, Reset link and its confirm) and the note while links are off.
  const linkRow = el("div", { className: o.look.link });
  const linkFace = el("span", { className: "face link", innerHTML: LINK_ICON });
  const linkSub = el("small", {});
  const linkName = el("span", { className: "who", textContent: "Anyone with the link" });
  linkName.append(linkSub);
  const linkRole = el("select", { className: o.look.role }, "Share link access");
  // (As the organization's menu: from the least.)
  for (const [v, t] of [["none", "No access"], ...[...ROLES].reverse()]) linkRole.append(new Option(t, v));
  linkRow.append(linkFace, linkName, linkRole);
  const linkBox = el("div", { className: "link-box" });
  const linkUrl = el("span", { className: "link-url" });
  const act = (text: string, more = "") => el("button", { type: "button", className: `link-act${more}`, textContent: text });
  const copy = act("Copy link"),
    reset = act("Reset link"),
    confirmReset = act("Confirm reset", " danger"),
    confirmOff = act("Confirm no access", " danger");
  linkBox.append(linkUrl, copy, reset, confirmReset, confirmOff);
  const linksOff = el("p", { className: "link-off", textContent: "Share links are turned off by an admin." });
  o.links.append(linkRow, linkBox, linksOff);
  // The two parts of a document in a shared folder: a heading over the document's own shares, and after the rows the
  // folder's people (drawn with each answer). They are made with the first answer that has a folder.
  const ownPart = el("h3", { className: "share-part", textContent: "On this document" });
  const given = el("div", { className: "share-given" });
  const editorsLabel = o.editors.closest("label")!;
  /** Until an answer says how it is, none of them shows, nor the organization's row, the owner's switch and the locked line. */
  const linkUnknown = () => {
    o.orgRow.hidden = linkRow.hidden = linkBox.hidden = linksOff.hidden = editorsLabel.hidden = o.locked.hidden = true;
    // (Nor the folder's part of the document that the dialog showed before.)
    ownPart.hidden = given.hidden = true;
    o.add.hidden = o.people.hidden = false;
  };
  linkUnknown();
  /**
   * A change that ends the link asks once, as its confirm button: Reset link (the old link stops working) and No access
   * (it stops, and a new one has a new address). Null: none asks.
   */
  let asked: "reset" | "off" | null = null;
  const ask = (a: typeof asked) => {
    asked = a;
    confirmReset.hidden = asked != "reset";
    confirmOff.hidden = asked != "off";
  };
  /** Who it's shared with (ls's access; the first read with the page's other parts: lsAtMount), or that after a change (share_document). */
  let first = true;
  const call = (
    change?: { login: string; role: string; add: boolean; reset: boolean; from?: string } | { editors: boolean }
  ): Promise<Shared> => {
    if (change && "editors" in change) return runTool("share_document", { document: o.doc(), editors_share: change.editors });
    if (change)
      return runTool("share_document", {
        document: o.doc(),
        login: change.login,
        // (A reset sends no role: the link keeps the one the server has, which an open list may be behind on.)
        ...(change.reset
          ? { reset_link: true }
          : {
              role: change.role as ToolArgs<"share_document">["role"],
              ...(change.from ? { from_role: change.from as ToolArgs<"share_document">["role"] } : {}),
            }),
        ...(change.add ? { add_user: true } : {}),
      });
    const ls = first ? lsAtMount(o.doc()) : runTool("ls", { document: o.doc() });
    first = false;
    return ls.then((r) => r.access!);
  };
  /** What the list shows now (with its changes on their way): a change of "*" or "/s" names the role it shows. */
  let drawn: Shared | null = null;
  function draw(shared: Shared) {
    drawn = shared;
    const { permissions = [], notUsers, avatars, publicSharing, organization, link } = shared;
    // Someone who may not share it has no list: the line says so, and nothing else shows.
    const shares = !!shared.permissions;
    o.locked.hidden = shares;
    o.locked.textContent = shared.editorsShare ? NOT_BY_NAME : OWNER_ONLY;
    o.add.hidden = o.people.hidden = !shares;
    // The owner's switch: for the owner only.
    editorsLabel.hidden = !permissions.some((p) => p.role == "owner" && p.login == o.me());
    o.editors.checked = shared.editorsShare;
    o.people.replaceChildren();
    /** Someone's face and name, in either part. */
    const person = (login: string): [HTMLElement, HTMLElement] => {
      const face = el("span", { className: "face", textContent: login.slice(0, 1).toUpperCase() });
      face.setAttribute("aria-hidden", "true");
      if (o.look.color) face.style.setProperty("--c", o.look.color(login));
      // Their picture, as the header's avatars show it; the initial stays under it, and shows if it doesn't load.
      const picture = safeAvatar(avatars?.[login]);
      if (picture) {
        const img = el("img", { src: picture, alt: "", draggable: false, referrerPolicy: "no-referrer" });
        img.addEventListener("error", () => img.remove());
        face.append(img);
      }
      const name = el("span", { className: "who", textContent: login });
      if (login == o.me()) name.append(el("small", { textContent: "you" }));
      return [face, name];
    };
    const from = shares ? shared.folder : undefined;
    ownPart.hidden = given.hidden = !from?.people.length;
    given.replaceChildren();
    if (from?.people.length) {
      if (!given.isConnected) {
        o.people.before(ownPart);
        o.links.after(given);
      }
      const head = el("h3", { className: "share-part", textContent: `From the folder “${from.name}”` });
      if (from.yours && o.toFolder) {
        const to = el("button", { type: "button", textContent: "Change in the folder" });
        to.addEventListener("click", () => o.toFolder!(from.id));
        head.append(to);
      }
      // Whoever may share a document ends what its folder gives, as they end any share: out of the folder.
      const out = el("button", { type: "button", textContent: "Take it out of the folder" });
      out.addEventListener("click", async () => {
        const lose = andList(from.people.map((p) => (p.login == o.me() ? "you" : p.login)));
        if (!confirm(`Take this document out of the folder “${from.name}”? ${lose} will no longer have it through the folder.`)) return;
        try {
          await runTool("move_document", { document: o.doc(), take_out: true });
          tell("");
        } catch (e) {
          tell((e as Error).message, true);
        }
        void read();
      });
      head.append(out);
      const list = el("ul", { className: `${o.people.className} given` }, `People who have it from the folder ${from.name}`);
      for (const p of from.people) {
        const li = el("li", { className: o.look.row });
        li.append(...person(p.login), el("span", { className: "fixed", textContent: ROLES.find(([v]) => v == p.role)?.[1] ?? "" }));
        list.append(li);
      }
      const says = `${from.yours ? "" : `Only ${from.owner} can change who the folder is shared with. `}Someone in both parts has the higher of the two while the document is in the folder.`;
      given.append(head, list, el("p", { className: "share-given-note", textContent: says }));
    }
    const pending = new Set(notUsers ?? []);
    let all = "none",
      byLink = "none";
    for (const p of permissions) {
      if (p.login == "*") {
        all = p.role;
        continue;
      }
      // The share link's permission (server/directory/links.ts) has its own row.
      if (p.login == "/s") {
        byLink = p.role;
        continue;
      }
      const [face, name] = person(p.login);
      // A share by email waits for that address's first sign-in (server/directory/sharee.ts).
      if (p.login.includes("@"))
        name.append(el("small", { textContent: "waiting", title: "Hasn't signed in yet: they'll see it when they first sign in" }));
      else if (pending.has(p.login))
        name.append(
          el("small", { className: "pending", textContent: "can't sign in yet", title: "Not a user of this server: an admin can add them" })
        );
      const li = el("li", { className: o.look.row });
      li.append(face, name);
      if (p.role == "owner") li.append(el("span", { className: "fixed", textContent: "Owner" }));
      else {
        const role = el("select", { className: o.look.role }, `Role for ${p.login}`);
        for (const [v, t] of ROLES) role.append(new Option(t, v, false, v == p.role));
        role.addEventListener("change", () => change(p.login, role.value));
        const x = el("button", { type: "button", title: `Stop sharing with ${p.login}`, ...o.look.remove }, `Stop sharing with ${p.login}`);
        x.addEventListener("click", () => change(p.login, "none"));
        li.append(role, x);
      }
      o.people.append(li);
    }
    // The organization's row: there where the server has one, whatever it says of links. Where anyone signs in it has
    // none, and a share with everyone made before is kept: its row is there to take it away, and offers nothing else.
    const keptAll = !organization && all != "none";
    o.orgRow.hidden = !shares || (!organization && !keptAll);
    o.orgName.textContent = orgName(organization?.name);
    for (const role of o.org.children as HTMLCollectionOf<HTMLOptionElement>)
      role.hidden = role.disabled = keptAll && role.value != "none" && role.value != all;
    o.org.value = all;
    o.orgSays.textContent = keptAll ? KEPT : orgSays(all);
    const signedOut = shared.signedOutLinks === true;
    linkRow.hidden = !publicSharing;
    linksOff.hidden = !shares || !!publicSharing;
    // (Until No access is confirmed, the menu has the role the link has.)
    linkRole.value = byLink;
    linkFace.classList.toggle("off", byLink == "none");
    linkSub.textContent = linkSays(byLink, signedOut);
    // (A link sealed under another key still opens, and the page can't show it: its Reset and No access still work.)
    linkBox.hidden = !publicSharing || byLink == "none";
    linkUrl.hidden = copy.hidden = !link;
    linkUrl.textContent = link ?? "";
    linkUrl.title = link ?? "";
    ask(asked);
  }
  /**
   * A change of the sharing: the list shows it at once; if the server refuses, the list is as before, and says why. An
   * email shows when the server answers whose it is: its account's username, or the address while it waits. `add`: an
   * admin lets them sign in first (the server's offer, when they can't). `reset`: the share link is a new one. `said`: what
   * the status line says once it's saved. When the last change on its way ends, the list is read again if another
   * overlapped it (their answers may come back in either order) or the server refused (it may have changed since).
   */
  async function change(login: string, role: string, add = false, o2: { reset?: boolean; said?: string } = {}): Promise<boolean> {
    const doc = o.doc(),
      before = last(),
      email = login.includes("@") ? login.toLowerCase() : null;
    // (Its confirm goes as it is pressed, before the list is drawn.)
    asked = null;
    // (A share with everyone, or the link, names the role the list shows, its changes on their way with it: a list that
    // is behind changes nothing the server has otherwise, and is read again. The server makes one where there is none.)
    const from =
      before && drawn && (login == "*" || login == "/s") ? (drawn.permissions?.find((p) => p.login == login)?.role ?? "none") : undefined;
    if (before && !email) {
      const perms = before.permissions ?? [];
      const others = perms.filter((p) => p.login != login);
      const at = perms.findIndex((p) => p.login == login);
      if (role != "none") others.splice(at < 0 ? others.length : at, 0, { login, role, granted: null });
      draw({ ...before, permissions: others });
    }
    tell(before ? "" : "Saving…");
    if (saving) again = true;
    saving++;
    changes++;
    try {
      const shared = await call({ login, role, add, reset: !!o2.reset, from });
      if (doc == o.doc()) {
        kept = { doc, shared };
        draw(shared);
        const waits = email && role != "none" && shared.permissions?.some((p) => p.login == email);
        tell(waits ? `${email} hasn't signed in yet: they'll see it when they first sign in.` : (o2.said ?? ""));
      }
      return true;
    } catch (e) {
      if (doc != o.doc()) return false;
      if (before) draw(before);
      again = true;
      const { message, offer } = e as Error & { offer?: string };
      tell(message, true, offer ? { label: offer, take: () => void change(login, role, true).then((ok) => ok && added()) } : undefined);
      return false;
    } finally {
      saving--;
      changes++;
      if (!saving && again) {
        again = false;
        void read();
      }
    }
  }
  /**
   * The owner's switch: saved as it's made; if the server refuses, it is as before, and the status line says why.
   * (A read on its way may lack it: it is dropped, as with any change.)
   */
  o.editors.addEventListener("change", async () => {
    const doc = o.doc(),
      before = last();
    tell("");
    saving++;
    changes++;
    try {
      const shared = await call({ editors: o.editors.checked });
      if (doc == o.doc()) {
        kept = { doc, shared };
        draw(shared);
        if (!shared.editorsShare) tell("Owner only.");
      }
    } catch (e) {
      if (doc != o.doc()) return;
      if (before) draw(before);
      again = true;
      tell((e as Error).message, true);
    } finally {
      saving--;
      changes++;
      if (!saving && again) {
        again = false;
        void read();
      }
    }
  });
  /** Reads who it's shared with, and draws it if the list shows. False: the read failed (it says why, if it has nothing to show). */
  async function read(): Promise<boolean> {
    const doc = o.doc(),
      at = changes;
    try {
      const shared = await call();
      // The list moved to another document while this read was in flight: its answer belongs to the old one.
      if (doc != o.doc()) return true;
      // A change overlapped the read: its answer may lack the change, and would undo what the list shows (a person
      // just added goes again). It is dropped, and the list is read again once no change is on its way.
      if (saving || at != changes) {
        if (saving) again = true;
        else void read();
        return true;
      }
      kept = { doc, shared };
      if (o.shown()) {
        draw(shared);
        if (o.status.textContent == LOADING) tell("");
      }
      return true;
    } catch (e) {
      if (doc == o.doc() && o.shown() && !last()) tell((e as Error).message, true);
      return false;
    }
  }
  /** Someone was added: the box is empty for the next. */
  function added() {
    who.value = "";
  }
  o.add.addEventListener("submit", async (e) => {
    e.preventDefault();
    const login = who.value.trim().replace(/^@/, "");
    if (login && (await change(login, (o.add.elements.namedItem("role") as HTMLSelectElement).value))) added();
  });
  o.org.addEventListener("change", () => change("*", o.org.value));
  /** The share link's role now, as the list has it. */
  const linkNow = () => last()?.permissions?.find((p) => p.login == "/s")?.role ?? "none";
  linkRole.addEventListener("change", () => {
    const was = linkNow(),
      role = linkRole.value;
    // (The menu shows No access while there is no link: choosing it turns a link off.)
    if (role == "none") {
      linkRole.value = was;
      ask("off");
      tell("Turn the link off? It stops working for good.");
    } else void change("/s", role, false, { said: was == "none" ? "Link created." : "" });
  });
  copy.addEventListener("click", async () => {
    const url = last()?.link;
    if (!url) return;
    if (
      !(await navigator.clipboard.writeText(url).then(
        () => true,
        () => false
      ))
    )
      return tell(url);
    tell("Copied.");
    copy.classList.add("copied");
    setTimeout(() => copy.classList.remove("copied"), 1400);
  });
  // Reset link asks first: the old link stops working.
  reset.addEventListener("click", () => {
    ask(asked == "reset" ? null : "reset");
    tell(asked ? "Old links stop working." : "");
  });
  confirmReset.addEventListener("click", () => void change("/s", linkNow(), false, { reset: true, said: "Link reset." }));
  confirmOff.addEventListener("click", () => void change("/s", "none", false, { said: "Link invalidated." }));
  return {
    tell,
    /** The list comes into view: the last answer for its document at once, or "Loading…" until `read` has one. */
    open() {
      const shared = last();
      ask(null);
      o.add.reset();
      if (shared) draw(shared);
      else {
        drawn = null;
        o.people.replaceChildren();
        linkUnknown();
      }
      tell(shared ? "" : LOADING);
      if (!o.add.hidden) who.focus();
    },
    read,
  };
}
