// Who a document is shared with, as a list a person changes: the people and their roles, "Anyone with the link" (only
// while the server lets users share publicly: the page hides it else, and the server refuses the share), and the form
// that adds someone. Each change is saved as it's made (the operation share_document, as an agent's is; ls
// reads the list), and shows before the server answers. Two pages have it, each with its own elements and look: the
// documents list's Share dialog (client/inline/documents.ts) and the editor's Share card (client/shell/sharing.ts).

import type { ToolArgs, ToolResult } from "../../contracts/tools/index";
import { safeAvatar } from "../../shared/avatars";
import { lsAtMount, runTool } from "./tools";

/** Who a document is shared with: ls's `access`, and share_document's answer. */
type Shared = NonNullable<ToolResult<"ls">["access"]>;

export interface ShareList {
  /** The document it shows now (its id): a page with one list for many documents changes it. */
  doc(): string;
  /** Who looks at it: their row says "you". */
  me(): string | undefined;
  /** The people's list, the form that adds one (its fields: `who`, `role`), the link's menu and the status line. */
  people: HTMLElement;
  add: HTMLFormElement;
  anyone: HTMLSelectElement;
  status: HTMLElement;
  /** Whether the person sees the list now: an answer that comes while they don't is kept, not drawn. */
  shown(): boolean;
  /** The page's look: the classes of a row and of its role menu, its Remove button, and a face's colour (none: the style's). */
  look: { row: string; role: string; remove: { className: string; innerHTML: string }; color?(login: string): string };
  /** After each draw: whether the server lets users share with anyone with the link. The page shows the link's menu only then. */
  link(publicSharing: boolean): void;
}

const ROLES = [
  ["editor", "Can edit"],
  ["commenter", "Can comment"],
  ["viewer", "Can view"],
];
const LOADING = "Loading…";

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
  /** Who it's shared with (ls's access; the first read with the page's other parts: lsAtMount), or that after a change (share_document). */
  let first = true;
  const call = (change?: { login: string; role: string; add: boolean }): Promise<Shared> => {
    if (change)
      return runTool("share_document", {
        document: o.doc(),
        login: change.login,
        role: change.role as ToolArgs<"share_document">["role"],
        ...(change.add ? { add_user: true } : {}),
      });
    const ls = first ? lsAtMount(o.doc()) : runTool("ls", { document: o.doc() });
    first = false;
    return ls.then((r) => r.access!);
  };
  function draw({ permissions = [], notUsers, avatars, publicSharing }: Shared) {
    o.people.replaceChildren();
    const pending = new Set(notUsers ?? []);
    let all = "none";
    for (const p of permissions) {
      if (p.login == "*") {
        all = p.role;
        continue;
      }
      // The share link's permission (server/directory/links.ts) is no person's row.
      if (p.login == "/s") continue;
      const face = el("span", { className: "face", textContent: p.login.slice(0, 1).toUpperCase() });
      face.setAttribute("aria-hidden", "true");
      if (o.look.color) face.style.setProperty("--c", o.look.color(p.login));
      // Their picture, as the header's avatars show it; the initial stays under it, and shows if it doesn't load.
      const picture = safeAvatar(avatars?.[p.login]);
      if (picture) {
        const img = el("img", { src: picture, alt: "", draggable: false, referrerPolicy: "no-referrer" });
        img.addEventListener("error", () => img.remove());
        face.append(img);
      }
      const name = el("span", { className: "who", textContent: p.login });
      if (p.login == o.me()) name.append(el("small", { textContent: "you" }));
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
    o.anyone.value = all;
    o.link(!!publicSharing);
  }
  /**
   * A change of the sharing: the list shows it at once; if the server refuses, the list is as before, and says why. An
   * email shows when the server answers whose it is: its account's username, or the address while it waits. `add`: an
   * admin lets them sign in first (the server's offer, when they can't).
   */
  async function change(login: string, role: string, add = false): Promise<boolean> {
    const doc = o.doc(),
      before = last(),
      email = login.includes("@") ? login.toLowerCase() : null;
    if (before && !email) {
      const perms = before.permissions ?? [];
      const others = perms.filter((p) => p.login != login);
      const at = perms.findIndex((p) => p.login == login);
      if (role != "none") others.splice(at < 0 ? others.length : at, 0, { login, role, granted: null });
      draw({ ...before, permissions: others });
    }
    tell(before ? "" : "Saving…");
    saving++;
    changes++;
    try {
      const shared = await call({ login, role, add });
      if (doc == o.doc()) {
        kept = { doc, shared };
        draw(shared);
        const waits = email && role != "none" && shared.permissions?.some((p) => p.login == email);
        tell(waits ? `${email} hasn't signed in yet: they'll see it when they first sign in.` : "");
      }
      return true;
    } catch (e) {
      if (doc != o.doc()) return false;
      if (before) draw(before);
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
  o.anyone.addEventListener("change", () => change("*", o.anyone.value));
  return {
    tell,
    /** The list comes into view: the last answer for its document at once, or "Loading…" until `read` has one. */
    open() {
      const shared = last();
      o.add.reset();
      if (shared) draw(shared);
      else o.people.replaceChildren();
      tell(shared ? "" : LOADING);
      who.focus();
    },
    read,
  };
}
