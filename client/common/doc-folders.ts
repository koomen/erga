// Folders on the documents list (/documents: server/pages/documents.ts writes the rows, server/directory/folders.ts
// has the rules). A folder's row opens and closes its documents, the rows under it, as a document's chevron does its
// pages; a long folder shows its latest ten, then a row that shows them all. A document goes into a folder by its
// row's Move button, or dragged onto the folder; out of it by the same menu, or dragged anywhere else. + Folder names
// a new one on a row of the list; a folder's own row has Rename, Delete (Leave, for one that someone shares with you)
// and Share. Each is the operation an agent has (move_document, set_folder, share_folder), and the rows follow as
// any change does (live-rows.ts). The page asks before a move into a shared folder or out of one, and before a
// folder goes; a refusal is the server's words in the browser's own box, as the list's other actions.
//
// Which folders are open is kept for the browser. Find shows every folder that holds a match, open.

import type { MenuItem, TreeMenu } from "../pages/pages-tree-menu";
import { andList, plural } from "../../shared/time";
import { refresh } from "./live-rows";
import { ROLES } from "./share-list";
import { runTool } from "./tools";

export interface DocFolders {
  /** A row as it comes in: a folder's buttons, a document's Move. */
  wire(row: HTMLElement): void;
  /** The rows, the words in Find or the scope changed: which rows show, each folder's count, the parts' headings. */
  layout(): void;
}

export interface DocFoldersConfig {
  list: HTMLElement;
  /** A folder's icon, as its row has it (for the row that names a new one). */
  icon: string;
  /** The close icon's SVG, for the share dialog's rows. */
  close: string;
  /** The words in Find now ("": none). */
  query(): string;
  /** The tree's script (pages-tree.js): its menu and its icons. */
  tree(): Promise<NonNullable<Window["ergaTree"]>>;
}

/** A long folder (more than LONG documents) shows its latest FIRST, then "Show all". */
const LONG = 12,
  FIRST = 10;
const OPEN_KEY = "erga:folders-open";
const count = (n: number) => plural(n, "document");
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};

export function docFolders(o: DocFoldersConfig): DocFolders {
  const { list } = o;
  const main = list.closest("main")!;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const open = new Set<string>(
    (() => {
      try {
        return JSON.parse(localStorage.getItem(OPEN_KEY) || "[]");
      } catch {
        return [];
      }
    })()
  );
  /** The long folders that show every document (until they close). */
  const whole = new Set<string>();
  const folderRows = () => [...list.querySelectorAll<HTMLElement>(":scope > li.folder[data-folder]")];
  const folderRow = (id: string) => list.querySelector<HTMLElement>(`:scope > li.folder[data-folder="${CSS.escape(id)}"]`);
  const docsOf = (id: string) => [...list.querySelectorAll<HTMLElement>(`:scope > li[data-in="${CSS.escape(id)}"]`)];
  const keysOf = (id: string) => docsOf(id).map((d) => d.dataset.live!);
  const people = (f: HTMLElement) => JSON.parse(f.dataset.people || "[]") as [string, string][];
  /** A folder that other people see: someone else's, or one of yours with people on it. */
  const shared = (f: HTMLElement | null): f is HTMLElement => !!f && (f.dataset.role != "owner" || people(f).length > 0);
  /** Who puts documents in a folder and takes them out: its owner and its editors. */
  const changes = (f: HTMLElement) => f.dataset.role == "owner" || f.dataset.role == "editor";

  /** What shows under a folder's row now: its documents, their pages, and its own lines. */
  const under = (f: HTMLElement) => {
    const out: HTMLElement[] = [];
    for (let n = f.nextElementSibling as HTMLElement | null; n && (!n.dataset.live || n.dataset.in == f.dataset.folder); )
      out.push(n), (n = n.nextElementSibling as HTMLElement | null);
    return out.filter((n) => n.offsetHeight > 0);
  };
  /** Rows open, or close, smoothly: each to its own height and back, together. Settles when they are done. */
  function slide(rows: HTMLElement[], opening: boolean): Promise<unknown> {
    if (still.matches || !rows.length) return Promise.resolve();
    return Promise.all(
      rows.map((r) => {
        for (const a of r.getAnimations()) a.cancel();
        const shut = { height: "0px", opacity: 0 },
          full = { height: `${r.offsetHeight}px`, opacity: 1 };
        r.classList.add("sliding");
        return r
          .animate(opening ? [shut, full] : [full, shut], { duration: 190, easing: "cubic-bezier(0.3, 0, 0.2, 1)" })
          .finished.catch(() => {})
          .then(() => r.classList.remove("sliding"));
      })
    );
  }

  function layout() {
    const q = !!o.query(),
      scope = list.dataset.scope ?? "all",
      filtered = q || scope != "all";
    for (const x of list.querySelectorAll(":scope > li.sub[data-of]")) x.remove();
    let any = false;
    for (const f of folderRows()) {
      const id = f.dataset.folder!,
        docs = docsOf(id).filter((d) => !d.hidden);
      const found = docs.filter((d) => !d.classList.contains("miss") && (scope == "all" || d.dataset.kind == scope));
      f.classList.toggle("miss", filtered && !found.length);
      any ||= !filtered || found.length > 0;
      const isOpen = q || open.has(id);
      for (const b of f.querySelectorAll(".twist, button.doc")) b.setAttribute("aria-expanded", String(isOpen));
      f.querySelector(".n")!.textContent = count(docs.length);
      // Its latest edit: its first document's.
      const t = f.querySelector("time")!,
        latest = docs[0]?.querySelector("time");
      if (latest) t.dateTime = latest.dateTime;
      else t.removeAttribute("datetime");
      t.textContent = latest?.textContent ?? "";
      t.title = latest?.title ?? "";
      // (Find shows everything it finds.)
      const cut = isOpen && !q && !whole.has(id) && found.length > LONG;
      for (const d of docs) {
        d.classList.toggle("shut", !isOpen);
        d.classList.remove("past");
      }
      if (cut) for (const d of found.slice(FIRST)) d.classList.add("past");
      const line = (cls: string, ...kids: (Node | string)[]) => {
        const li = el("li", { className: `sub ${cls}` }, ...kids);
        li.dataset.of = id;
        return li;
      };
      if (isOpen && !docs.length && !filtered)
        f.after(
          line(
            "hint",
            el("p", { className: "sub-wait", textContent: "No documents in this folder. Drag one here, or use a row’s Move button." })
          )
        );
      if (cut) {
        const more = el("button", { type: "button", className: "more-btn", textContent: `Show all ${found.length} documents` });
        more.addEventListener("click", () => {
          whole.add(id);
          const before = new Set(under(f));
          layout();
          void slide(
            under(f).filter((r) => !before.has(r)),
            true
          );
        });
        // After its tenth document, and that one's pages if they are open.
        let last = found[FIRST - 1]!;
        while (last.nextElementSibling && !(last.nextElementSibling as HTMLElement).dataset.live)
          last = last.nextElementSibling as HTMLElement;
        last.after(line("more", more));
      }
    }
    // The two parts' headings: Folders while there is one (or one is being named), Documents under it while both show.
    const naming = !!list.querySelector(":scope > li.naming-row");
    const loose = [...list.querySelectorAll<HTMLElement>(':scope > li[data-live^="doc:"]:not([data-in], [hidden], .miss)')].some(
      (d) => scope == "all" || d.dataset.kind == scope
    );
    const head = (key: string) => list.querySelector<HTMLElement>(`:scope > li[data-live="part:${key}"]`)!;
    for (const h of [head("folders"), head("documents")]) h.classList.remove("miss");
    head("folders").hidden = !any && !naming;
    head("documents").hidden = head("folders").hidden || !loose;
  }

  /** A folder opens or closes: its rows slide, and the browser keeps which are open. */
  async function toggle(f: HTMLElement) {
    const id = f.dataset.folder!,
      was = open.has(id);
    if (was) open.delete(id);
    else open.add(id);
    whole.delete(id);
    try {
      localStorage.setItem(OPEN_KEY, JSON.stringify([...open].filter((x) => folderRow(x))));
    } catch {}
    if (!was) {
      layout();
      return void slide(under(f), true);
    }
    // (The chevron turns at once; the rows go when they have closed.)
    for (const b of f.querySelectorAll(".twist, button.doc")) b.setAttribute("aria-expanded", "false");
    await slide(under(f), false);
    layout();
  }

  // A folder's name, typed on a row of the list: a new folder's (+ Folder), or a folder's own (Rename). Enter keeps
  // it; so does leaving the field, with a name that is good. Escape, an empty name or the same name changes nothing.
  // A name that is refused stays in the field, with the reason beside it.
  function name(f: HTMLElement | null, then?: (id: string) => void) {
    list.querySelector(":scope > li.naming-row")?.remove();
    const was = f?.dataset.name ?? "";
    const input = el("input", {
      className: "naming",
      value: was,
      placeholder: "Folder name",
      maxLength: 80,
      autocomplete: "off",
      spellcheck: false,
    });
    input.setAttribute("aria-label", f ? `Rename the folder ${was}` : "Name the new folder");
    const error = el("span", { className: "naming-error" });
    error.setAttribute("role", "alert");
    const icon = el("span", { className: "kind", innerHTML: o.icon });
    icon.setAttribute("aria-hidden", "true");
    const hidden = f ? [...f.querySelectorAll<HTMLElement>(":scope > .name > :is(button.doc, .note)")] : [];
    const row = f ?? el("li", { className: "folder naming-row" });
    if (f) f.querySelector(".name")!.append(icon, input, error);
    else {
      const twist = el("span", { className: "twist none" });
      row.append(
        el("div", { className: "name" }, twist, icon, input, error),
        el("div", { className: "sh" }),
        el("time"),
        el("div", { className: "acts" })
      );
      list.hidden = false;
      list.querySelector(':scope > li[data-live="part:folders"]')!.after(row);
    }
    for (const h of hidden) h.hidden = true;
    layout();
    let done = false;
    const end = () => {
      done = true;
      if (!f) row.remove();
      else {
        icon.remove();
        input.remove();
        error.remove();
        for (const h of hidden) h.hidden = false;
      }
      layout();
    };
    const keep = async (leaving: boolean) => {
      if (done) return;
      const typed = input.value.trim().replace(/\s+/g, " ");
      if (!typed || typed == was) return end();
      done = true;
      try {
        const { folder } = await runTool("set_folder", f ? { folder: f.dataset.folder, name: typed } : { name: typed });
        end();
        await refresh(`folder:${folder!.id}`, ...keysOf(folder!.id));
        then?.(folder!.id);
      } catch (e) {
        if (leaving) return end();
        done = false;
        error.textContent = (e as Error).message;
        input.focus();
      }
    };
    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key == "Enter") void keep(false);
      else if (e.key == "Escape") end();
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    input.addEventListener("blur", () => void keep(true));
    row.scrollIntoView({ block: "nearest" });
    input.focus({ preventScroll: true });
    input.select();
  }
  document.querySelector(".new-folder")?.addEventListener("click", () => name(null));

  /**
   * Moves a document (its row's key) into a folder, or out of its folder (""). A shared folder shares what is in it:
   * the page says who gets it, or who has it no more, and asks first. The server decides who may (folders.ts).
   */
  async function move(key: string, to: string) {
    const row = list.querySelector<HTMLElement>(`:scope > li[data-live="${CSS.escape(key)}"]`);
    if (!row || (row.dataset.in ?? "") == to) return;
    const from = row.dataset.in ? folderRow(row.dataset.in) : null,
      into = to ? folderRow(to) : null,
      title = row.dataset.title;
    const who = (f: HTMLElement) => andList((JSON.parse(f.dataset.others || "[]") as string[]).filter((l) => l != row.dataset.owner));
    // You have it through the folder it leaves: out of that folder, it is no longer yours to open.
    const lose = shared(from) && "via" in row.dataset;
    const says: string[] = [];
    if (shared(from) && (who(from) || lose))
      says.push(
        who(from)
          ? `${who(from)} will no longer have it through the folder “${from.dataset.name}”${lose ? ", and neither will you" : ""}.`
          : "You will no longer have it."
      );
    if (shared(into) && who(into)) says.push(`It will be shared with ${who(into)} for as long as it is in “${into.dataset.name}”.`);
    const where = into
      ? `into the ${shared(into) ? "shared " : ""}folder “${into.dataset.name}”`
      : `out of the shared folder “${from?.dataset.name}”`;
    if (says.length && !confirm(`Move “${title}” ${where}? ${says.join(" ")}`)) return;
    try {
      await runTool("move_document", { document: row.dataset.id!, folder: to });
      await refresh(key);
      // The folder that took it says so for a moment (it may be closed).
      const took = to ? folderRow(to) : null;
      took?.classList.add("took");
      setTimeout(() => took?.classList.remove("took"), 700);
    } catch (e) {
      alert((e as Error).message);
    }
  }

  // Move's menu (the pages tree's): the folders you may put documents in, A to Z, the one it is in checked; Documents,
  // for one in a folder; New folder, which names one on the list and then moves the document there; and, where the
  // row has no room for its Archive button (a narrow phone), Archive.
  let menu: TreeMenu | null = null;
  async function moveMenu(b: HTMLElement) {
    const tree = await o.tree();
    menu ??= tree.menu(list);
    if (menu.isAnchor(b)) return menu.close();
    const row = b.closest("li")!,
      key = row.dataset.live!,
      now = row.dataset.in ?? "";
    const to = folderRows().filter(changes);
    const archive = row.querySelector<HTMLElement>("button.move");
    const items: MenuItem[] = [
      { head: "Move to" },
      ...to.map(
        (f): MenuItem => ({
          label: f.dataset.name!,
          icon: tree.icons.folder,
          on: f.dataset.folder == now,
          ...(shared(f) ? { note: "shared" } : {}),
          run: () => void move(key, f.dataset.folder!),
        })
      ),
      ...(now ? [{ label: "Documents", icon: tree.icons.page, note: "no folder", run: () => void move(key, "") }] : []),
      ...(to.length || now ? ["-" as const] : []),
      { label: "New folder…", icon: tree.icons.newFolder, run: () => name(null, (id) => void move(key, id)) },
      ...(archive && !archive.offsetWidth
        ? ["-" as const, { label: "Archive", icon: archive.querySelector("svg")!.outerHTML, run: () => archive.click() }]
        : []),
    ];
    menu.open(b, items);
  }

  // Share, for a folder of yours: the people it is shared with, by name, each with a role. Each change is saved as it
  // is made (share_folder). A refusal may come with an offer, a button that shares another way: a document in it that
  // is not yours to share stops the first share ("Take it out of the folder"); someone who can't sign in yet stops an
  // admin's ("Add … to this server and share", as a document's Share has it).
  const dlg = document.getElementById("share-folder") as HTMLDialogElement,
    add = dlg.querySelector<HTMLFormElement>("form.add")!,
    who = add.elements.namedItem("who") as HTMLInputElement,
    hint = dlg.querySelector<HTMLElement>(".hint")!;
  let sharing = "",
    withThem: { login: string; role: string }[] = [];
  const tell = (text: string, error = false, offer?: { label: string; take(): void }) => {
    hint.textContent = text;
    hint.classList.toggle("error", error);
    if (!offer) return;
    const b = el("button", { type: "button", className: "text-btn offer", textContent: offer.label });
    b.addEventListener("click", offer.take);
    hint.append(b);
  };
  function drawPeople() {
    const person = (login: string, ...rest: Node[]) => {
      const face = el("span", { className: "face", textContent: login.slice(0, 1) });
      face.setAttribute("aria-hidden", "true");
      return el("li", {}, face, ...rest);
    };
    const me = el("span", { className: "who", textContent: dlg.dataset.me }, el("small", { textContent: "you" }));
    dlg.querySelector(".people")!.replaceChildren(
      person(dlg.dataset.me!, me, el("span", { className: "fixed", textContent: "Owner" })),
      ...withThem.map((p) => {
        const label = el("span", { className: "who", textContent: p.login });
        // (An address waits for its first sign-in, as a document's share does.)
        if (p.login.includes("@"))
          label.append(el("small", { textContent: "waiting", title: "Hasn't signed in yet: they'll see it when they first sign in" }));
        const role = el("select");
        role.setAttribute("aria-label", `Role for ${p.login}`);
        for (const [v, t] of ROLES) role.append(new Option(t, v, false, v == p.role));
        role.addEventListener("change", () => void change(p.login, role.value));
        const x = el("button", { type: "button", className: "act", innerHTML: o.close, title: `Stop sharing with ${p.login}` });
        x.setAttribute("aria-label", `Stop sharing with ${p.login}`);
        x.addEventListener("click", () => void change(p.login, "none"));
        return person(p.login, label, role, x);
      })
    );
  }
  async function change(login: string, role: string, also: { take_out?: true; add_user?: true } = {}): Promise<boolean> {
    const id = sharing;
    tell("");
    try {
      const { folder } = await runTool("share_folder", {
        folder: id,
        login,
        role: role as "editor" | "commenter" | "viewer" | "none",
        ...also,
      });
      void refresh(`folder:${id}`, ...keysOf(id));
      if (id != sharing) return true;
      withThem = [...folder.people];
      drawPeople();
      return true;
    } catch (e) {
      if (id != sharing) return false;
      drawPeople();
      const { message, offer } = e as Error & { offer?: string };
      tell(
        message,
        true,
        offer
          ? {
              label: offer,
              take: () =>
                void change(login, role, { ...also, ...(offer.startsWith("Take ") ? { take_out: true } : { add_user: true }) }).then(
                  (ok) => ok && (who.value = "")
                ),
            }
          : undefined
      );
      return false;
    }
  }
  add.addEventListener("submit", async (e) => {
    e.preventDefault();
    const login = who.value.trim().replace(/^@/, "");
    if (login && (await change(login, (add.elements.namedItem("role") as HTMLSelectElement).value))) who.value = "";
  });
  dlg.querySelector(".done")!.addEventListener("click", () => dlg.close());
  function share(f: HTMLElement) {
    sharing = f.dataset.folder!;
    withThem = people(f).map(([login, role]) => ({ login, role }));
    dlg.querySelector("h2")!.textContent = `Share the folder “${f.dataset.name}”`;
    add.reset();
    tell("");
    drawPeople();
    dlg.showModal();
    who.focus();
  }

  /** Deletes a folder of yours, or leaves one that someone shares with you: its documents are deleted by neither. */
  async function end(f: HTMLElement, leave: boolean) {
    const id = f.dataset.folder!,
      docs = docsOf(id),
      k = docs.length,
      label = f.dataset.name;
    let ask: string | null;
    if (leave) {
      const got = docs.filter((d) => "via" in d.dataset).length;
      ask = `Leave the folder “${label}”? ${got ? `You will no longer have the ${count(got)} it shares with you.` : "You will no longer see it."}${
        k > got
          ? ` The ${k - got == 1 ? "document" : `${k - got} documents`} in it that you have without the folder ${k - got == 1 ? "stays" : "stay"} on your list.`
          : ""
      }`;
    } else {
      const them = andList(people(f).map(([l]) => l));
      const stay = `Its ${k == 1 ? "document stays" : `${k} documents stay`} in Documents, in no folder`;
      ask = them
        ? `Delete the shared folder “${label}”? ${k ? `${stay}, and ${them} will no longer have ${k == 1 ? "it" : "them"} through this folder` : `${them} will no longer see it`}. No document is deleted.`
        : k
          ? `Delete the folder “${label}”? ${stay}. No document is deleted.`
          : null;
    }
    if (ask && !confirm(ask)) return;
    const keys = keysOf(id);
    try {
      await runTool("set_folder", { folder: id, ...(leave ? { leave: true } : { delete: true }) });
      await refresh(`folder:${id}`, ...keys);
    } catch (e) {
      alert((e as Error).message);
    }
  }

  // Dragging a document's row: onto a folder's row, or onto a row in that folder, puts it in; anywhere else on the
  // page takes it out of its folder. (Some browsers say a drag is over the text itself, not its element: elOf.)
  const elOf = (e: Event) => ((e.target as Node | null)?.nodeType == 1 ? (e.target as Element) : (e.target as Node | null)?.parentElement);
  let dragged: { key: string; in: string } | null = null,
    after: (() => void) | null = null;
  const mark = (to: string | null) => {
    for (const x of document.querySelectorAll(".drop")) x.classList.remove("drop");
    if (to != null) (to ? folderRow(to) : main)?.classList.add("drop");
  };
  /** Where a drop here puts the dragged document: a folder's id, "" for no folder; null: nowhere new. */
  const dropAt = (e: Event) => {
    if (!dragged) return null;
    const at = elOf(e),
      li = at?.closest<HTMLElement>("li.folder[data-folder], li[data-in], li[data-of]");
    const f = li ? folderRow(li.dataset.folder ?? li.dataset.in ?? li.dataset.of!) : null;
    const to = f ? (changes(f) ? f.dataset.folder! : null) : at?.closest("main") ? "" : null;
    return to == dragged.in ? null : to;
  };
  const run = () => {
    const go = after;
    after = null;
    go?.();
  };
  main.addEventListener("dragstart", (e) => {
    const li = elOf(e)?.closest<HTMLElement>('li[data-live^="doc:"][draggable]');
    if (!li || !e.dataTransfer) return;
    dragged = { key: li.dataset.live!, in: li.dataset.in ?? "" };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", li.dataset.title ?? "");
    // The picture that follows the pointer is the row alone. Trap: a browser takes the box of the row with all that is
    // in it (the sharing card that opens under it, two or three rows tall) and paints whatever that box covers, the
    // next rows too. "lifting" makes the row a layer of its own without the card, for the moment the browser takes the
    // picture: after this event, before the next frame.
    li.classList.add("lifting");
    const box = li.getBoundingClientRect();
    e.dataTransfer.setDragImage(li, e.clientX - box.left, e.clientY - box.top);
    requestAnimationFrame(() => {
      li.classList.remove("lifting");
      if (!dragged) return;
      li.classList.add("dragging");
      main.classList.toggle("dragging-out", !!dragged.in);
    });
  });
  main.addEventListener("dragend", () => {
    setTimeout(run);
    dragged = null;
    mark(null);
    main.classList.remove("dragging-out");
    for (const x of list.querySelectorAll(".dragging")) x.classList.remove("dragging");
  });
  main.addEventListener("dragover", (e) => {
    const to = dropAt(e);
    mark(to);
    if (to == null) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "move";
  });
  main.addEventListener("dragleave", (e) => {
    if (!e.relatedTarget || !main.contains(e.relatedTarget as Node)) mark(null);
  });
  main.addEventListener("drop", (e) => {
    const to = dropAt(e);
    mark(null);
    main.classList.remove("dragging-out");
    if (to == null || !dragged) return;
    e.preventDefault();
    const { key } = dragged;
    dragged = null;
    // Trap: the move runs once the drag is over (dragend; or soon, if the row is gone by then and no dragend comes).
    // It may ask a question first, and a box that opens during a drag ends the drag in some browsers.
    after = () => void move(key, to);
    setTimeout(run, 200);
  });

  return {
    layout,
    wire(row) {
      // (Its menu is the tree's script: one that doesn't load says so.)
      row
        .querySelector<HTMLElement>("button.file")
        ?.addEventListener("click", (e) => void moveMenu(e.currentTarget as HTMLElement).catch((x) => alert((x as Error).message)));
      if (!row.dataset.folder) return;
      for (const b of row.querySelectorAll(".twist, button.doc")) b.addEventListener("click", () => void toggle(row));
      row.querySelector("button.rename")?.addEventListener("click", () => name(row));
      row.querySelector("button.delete")?.addEventListener("click", () => void end(row, false));
      row.querySelector("button.leave")?.addEventListener("click", () => void end(row, true));
      row.querySelector("button.share-folder")?.addEventListener("click", () => share(row));
    },
  };
}
