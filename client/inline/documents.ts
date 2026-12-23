// The documents list's script (/documents, server/pages/documents.ts): times in the reader's own language and zone, the New
// document picker, a question before deleting, Archive (Unarchive on /documents/archived, Save on /documents/scratch), the share dialog, each
// document's pages beneath its row, and on /documents its folders (client/common/doc-folders.ts).

import { forgetDrafts } from "../common/agent-panel";
import { docFolders } from "../common/doc-folders";
import { fastClick } from "../common/fast-click";
import { findRows } from "../common/find-rows";
import { imgFallback } from "../common/img-fallback";
import { liveList } from "../common/live-rows";
import { shareList } from "../common/share-list";
import type { ToolArgs, ToolName, ToolResult } from "../../contracts/tools/index";
import { runTool, type ToolRunner } from "../common/tools";
import type { TreeHandle } from "../pages/pages-tree";
import times from "./times";

export interface DocsConfig {
  /** The close icon's SVG, for the share dialog's rows. */
  close: string;
  /** pages-tree.js's address. */
  tree: string;
  /** The ?user= a local tab carries, for the tree's reads ("" without). */
  query: string;
  /** The editor's scripts, to fetch ahead for a document you may edit. */
  editor: string[];
  /** A folder's icon, as its row has it. */
  folder: string;
}

export default function docs(c: DocsConfig): void {
  // Times in the reader's own language and zone, and a question before deleting.
  times();
  // A face's picture that doesn't load goes, and the initial under it shows: in a row that comes later too.
  imgFallback(document);
  // (New: its dialog, client/inline/new-doc.ts.)
  // The chevrons, Share and the share card's buttons act as the press starts (client/common/fast-click.ts). Delete keeps its click.
  fastClick(document, "button.twist, button.share, button.who, #share .copy, #share .done, #who-has .copy, #who-has .done");
  /** A row's Delete: a question first, then the operation delete_document, as an agent's is; the row goes at once. */
  function wireDelete(f: HTMLFormElement) {
    const q =
      "disk" in f.dataset
        ? "Take “" + f.dataset.title + "” off your list? Its files stay where they are."
        : "Delete “" + f.dataset.title + "”? This can't be undone.";
    // Delete is the operation delete_document, as an agent's is; the list follows.
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!confirm(q)) return;
      await gone(f.closest("li")!, "delete_document", (f.elements.namedItem("id") as HTMLInputElement).value);
    });
  }
  /** The rows on their way out (their keys): hidden until the server answers, a row that changes meanwhile too. */
  const going = new Set<string>();
  const rowOf = (key: string) => list.querySelector<HTMLElement>(`:scope > li[data-live="${CSS.escape(key)}"]`);
  /** Takes a row off the list at once, then runs its operation; if the server refuses, the row is back, and says why. */
  async function gone(row: HTMLElement, op: string, id: string | undefined) {
    const key = row.dataset.live!;
    going.add(key);
    row.hidden = true;
    counted();
    try {
      await runTool(op as "archive_document" | "unarchive_document" | "save_document" | "delete_document", { document: id ?? "" });
      // (With the document go the messages half typed to the agent on it.)
      if (op == "delete_document" && id) forgetDrafts(id);
      going.delete(key);
      const now = rowOf(key);
      if (now) removing(now);
      now?.remove();
    } catch (err) {
      going.delete(key);
      const now = rowOf(key);
      if (now) now.hidden = false;
      alert((err as Error).message);
    }
    counted();
  }
  /** A row's Archive, Unarchive or Save: the operation (data-op: archive_document, say), as an agent's is; the row goes at once. */
  function wireMove(b: HTMLButtonElement) {
    b.addEventListener("click", () => gone(b.closest("li")!, b.dataset.op!, b.dataset.id));
  }
  // Sharing: each change is saved as it's made (client/common/share-list.ts); the row follows, as any change does.
  const share = document.getElementById("share") as HTMLDialogElement,
    org = document.getElementById("share-org") as HTMLSelectElement;
  let doc: { id: string; title: string; address: string } | null = null;
  const sharing = shareList({
    doc: () => doc?.id ?? "",
    me: () => share.dataset.me,
    people: share.querySelector(".people")!,
    add: share.querySelector<HTMLFormElement>("form.add")!,
    orgRow: org.closest<HTMLElement>(".share-row")!,
    org,
    orgName: share.querySelector("label[for=share-org] span")!,
    orgSays: share.querySelector("label[for=share-org] small")!,
    links: share.querySelector(".links")!,
    status: document.getElementById("share-hint")!,
    locked: share.querySelector(".locked")!,
    editors: document.getElementById("share-editors") as HTMLInputElement,
    shown: () => share.open,
    look: { row: "", link: "share-row", role: "", remove: { className: "act", innerHTML: c.close } },
    // (The folder's part of a document in a shared folder: its button opens the folder's own Share. Only /documents
    // has the folders' rows: the archive and the scratch list have no such button.)
    ...(document.querySelector('ol.rows[data-live-order="asc"]')
      ? {
          toFolder: (id: string) => {
            share.close();
            rowOf(`folder:${id}`)?.querySelector<HTMLElement>("button.share-folder")?.click();
          },
        }
      : {}),
  });
  /** A row's Share: the dialog, with who it's shared with. */
  const wireShare = (b: HTMLElement) =>
    b.addEventListener("click", () => {
      doc = { id: b.dataset.id!, title: b.dataset.title!, address: b.dataset.address! };
      share.querySelector("h2")!.textContent = "Share “" + doc.title + "”";
      share.showModal();
      sharing.open();
      void sharing.read();
    });
  share.querySelector(".copy")!.addEventListener("click", async () => {
    const url = location.origin + doc!.address;
    try {
      await navigator.clipboard.writeText(url);
      sharing.tell("Link copied: " + url);
    } catch {
      sharing.tell(url);
    }
  });
  share.querySelector(".done")!.addEventListener("click", () => share.close());
  // A document that this person may not share: its row's cell opens "Who has", the same read only, which came with
  // the row (server/pages/documents.ts, whoHas). A folder that someone shares with them has the same (it has no link).
  const who = document.getElementById("who-has") as HTMLDialogElement,
    whoHint = who.querySelector<HTMLElement>(".hint")!;
  let whose = "";
  const wireWho = (b: HTMLElement) =>
    b.addEventListener("click", () => {
      whose = b.dataset.address ?? "";
      who.querySelector<HTMLElement>(".copy")!.hidden = !whose;
      who.querySelector("h2")!.textContent = b.dataset.heading ?? "Who has “" + b.dataset.title + "”";
      who.querySelector(".who-has")!.replaceChildren(b.querySelector("template")!.content.cloneNode(true));
      whoHint.textContent = "";
      who.showModal();
    });
  who.querySelector(".copy")!.addEventListener("click", async () => {
    const url = location.origin + whose;
    try {
      await navigator.clipboard.writeText(url);
      whoHint.textContent = "Link copied: " + url;
    } catch {
      whoHint.textContent = url;
    }
  });
  who.querySelector(".done")!.addEventListener("click", () => who.close());
  // A document's pages, beneath its row: the tree. The script loads once the list is up and the tab is idle, and a
  // document's pages are read as the pointer heads for its row, together, so a click shows them at once. Each document's last
  // answer is kept for the tab: opened again, or on the next visit, its pages show straight away, and are read again behind.
  // Pages open in the editor for those who may edit, in the viewer otherwise. Which are open is remembered for the tab.
  let treeJs: Promise<NonNullable<Window["ergaTree"]>> | null = null;
  const loadTree = () =>
    (treeJs ??= import(c.tree).then(
      () => window.ergaTree!,
      () => {
        treeJs = null;
        throw new Error("Couldn't load the pages: check your connection and try again.");
      }
    ));
  (window.requestIdleCallback ?? setTimeout)(() => loadTree().catch(() => {}));
  const treeQuery = c.query;
  // A tree read ahead of the click, handed to the tree for its first read (once), if it's still fresh.
  const ahead = new Map<string, { at: number; answer: Promise<ToolResult<"ls">> }>();
  const readAhead = (id: string) => {
    const a = ahead.get(id);
    if (a && Date.now() - a.at < 10000) return;
    const answer = runTool("ls", { document: id });
    answer.catch(() => {});
    ahead.set(id, { at: Date.now(), answer });
  };
  const runFor = (id: string): ToolRunner =>
    (<K extends ToolName>(name: K, args?: ToolArgs<K>): Promise<ToolResult<K>> => {
      const a = ahead.get(id);
      if (a && name == "ls") {
        ahead.delete(id);
        if (Date.now() - a.at < 10000)
          return a.answer.then(
            (r) => r as ToolResult<K>,
            () => (runTool as (n: K, a?: ToolArgs<K>) => Promise<ToolResult<K>>)(name, args)
          );
      }
      return (runTool as (n: K, a?: ToolArgs<K>) => Promise<ToolResult<K>>)(name, args);
    }) as ToolRunner;
  const keptKey = (id: string) => "erga:docs-tree:" + id;
  const kept = (id: string) => {
    try {
      return JSON.parse(sessionStorage.getItem(keptKey(id)) || "null");
    } catch {
      return null;
    }
  };
  const keep = (id: string, answer: { entries: unknown; canEdit: unknown }) => {
    try {
      sessionStorage.setItem(keptKey(id), JSON.stringify({ entries: answer.entries, canEdit: answer.canEdit }));
    } catch {}
  };
  const openKey = "erga:docs-open";
  const opened = new Set<string>(
    (() => {
      try {
        return JSON.parse(sessionStorage.getItem(openKey) || "[]");
      } catch {
        return [];
      }
    })()
  );
  const saveOpened = () => {
    try {
      sessionStorage.setItem(openKey, JSON.stringify([...opened]));
    } catch {}
  };
  const trees = new Map<string, TreeHandle>(),
    readAt = new Map<string, number>();
  async function showPages(b: HTMLElement, open: boolean) {
    const id = b.dataset.id!;
    b.setAttribute("aria-expanded", String(open));
    if (open) opened.add(id);
    else opened.delete(id);
    saveOpened();
    let sub = document.getElementById("pages-" + id);
    // Opened again: its pages are there already; read again only if they're more than a few seconds old.
    if (sub) {
      sub.hidden = !open;
      if (!open) trees.get(id)?.closeMenu();
      if (open && Date.now() - (readAt.get(id) ?? 0) > 4000) trees.get(id)?.refresh({ quiet: true });
      return;
    }
    if (!open) return;
    readAhead(id);
    sub = Object.assign(document.createElement("li"), { id: "pages-" + id, className: "sub" });
    const box = Object.assign(document.createElement("div"), { className: "sub-tree" });
    // Until the tree's script runs: the pages kept from before, or a quiet line saying they're on their way.
    box.append(Object.assign(document.createElement("p"), { className: "sub-wait", textContent: "Loading pages…" }));
    sub.append(box);
    b.closest("li")!.after(sub);
    try {
      const t = await loadTree();
      box.replaceChildren();
      trees.set(
        id,
        t.mountTree(box, {
          id,
          base: b.dataset.base!,
          editing: "edit" in b.dataset,
          query: treeQuery,
          rootTitle: b.dataset.title,
          label: "Pages of " + b.dataset.title,
          initial: kept(id),
          run: runFor(id),
          onChange: (a) => {
            readAt.set(id, Date.now());
            keep(id, a);
          },
        })
      );
    } catch (e) {
      box.className = "sub-tree error";
      box.textContent = (e as Error).message;
    }
  }
  // Opening a document, ahead of the click: as the pointer rests on its row, or focus comes to it, the browser fetches its page
  // (speculation rules: the click's navigation then takes that answer instead of asking again), and the editor's files for one
  // you may edit (kept for good, by their hashed names). Its room wakes too: the tree read above goes through the room, after
  // the same access check as the page. Each document once, and at most WARM_MAX a minute, so a pointer sweeping down
  // the list fetches little. A browser without speculation rules gets the files and the room only (the page itself is never
  // cached, so a plain prefetch of it would be thrown away).
  const SPECULATE = !!HTMLScriptElement.supports?.("speculationrules"),
    WARM_MAX = 6;
  // The rules are a script: they take the page's nonce (server/security.ts).
  const NONCE = (document.currentScript as HTMLScriptElement | null)?.nonce ?? "";
  const warmed = new Set<string>();
  let warmTimes: number[] = [],
    filesWarmed = false;
  const warm = (a: HTMLAnchorElement, edit: boolean) => {
    // (With its #edit: Chrome takes a prefetch only for the very address the click goes to, fragment and all.)
    const url = a.href,
      now = Date.now();
    if (warmed.has(url)) return;
    warmTimes = warmTimes.filter((t) => now - t < 60000);
    if (warmTimes.length >= WARM_MAX) return;
    warmTimes.push(now);
    warmed.add(url);
    if (SPECULATE)
      document.head.append(
        Object.assign(document.createElement("script"), {
          type: "speculationrules",
          nonce: NONCE,
          textContent: JSON.stringify({ prefetch: [{ source: "list", urls: [url] }] }),
        })
      );
    if (edit && !filesWarmed) {
      filesWarmed = true;
      for (const href of c.editor) document.head.append(Object.assign(document.createElement("link"), { rel: "prefetch", href }));
    }
  };
  /** A row's chevron: its pages beneath it, read ahead as the pointer rests on the row. */
  function wireTwist(b: HTMLElement) {
    // The pointer resting on a row (or the chevron or the title focused, or touched): its pages are read, the script fetched,
    // and the document's page fetched ahead (warm).
    let rest: ReturnType<typeof setTimeout> | undefined;
    const li = b.closest("li")!,
      a = li.querySelector<HTMLAnchorElement>("a.doc")!,
      edit = "edit" in b.dataset;
    const ready = () => {
      if (!trees.has(b.dataset.id!)) readAhead(b.dataset.id!);
      loadTree().catch(() => {});
    };
    const opening = () => {
      ready();
      warm(a, edit);
    };
    li.addEventListener("pointerenter", () => {
      clearTimeout(rest);
      rest = setTimeout(opening, 60);
    });
    li.addEventListener("pointerleave", () => clearTimeout(rest));
    a.addEventListener("focus", opening);
    a.addEventListener("pointerdown", opening);
    b.addEventListener("focus", ready);
    b.addEventListener("pointerdown", ready);
    b.addEventListener("click", () => showPages(b, b.getAttribute("aria-expanded") != "true"));
    if (opened.has(b.dataset.id!)) showPages(b, true);
  }
  /** A row's listeners: as the page loads, and for each row that changes while it's open. */
  function wire(row: HTMLElement) {
    const f = row.querySelector<HTMLFormElement>("form[data-title]"),
      s = row.querySelector<HTMLElement>("button.share"),
      w = row.querySelector<HTMLElement>("button.who"),
      t = row.dataset.folder ? null : row.querySelector<HTMLElement>("button.twist"),
      m = row.querySelector<HTMLButtonElement>("button.move");
    folders?.wire(row);
    if (going.has(row.dataset.live ?? "")) row.hidden = true;
    if (f) wireDelete(f);
    if (m) wireMove(m);
    if (s) wireShare(s);
    if (w) wireWho(w);
    if (t) wireTwist(t);
  }
  /** A row going: its pages beneath it go with it. */
  function removing(row: HTMLElement) {
    const id = row.dataset.live?.startsWith("doc:") ? row.dataset.live.slice("doc:".length) : "";
    if (id) {
      trees.get(id)?.destroy();
      document.getElementById("pages-" + id)?.remove();
      trees.delete(id);
    }
  }
  /** The count, the column labels, the empty list's words and the find box, as the rows and the words typed are now. */
  function counted() {
    // (The folders' rows and the parts' headings are no documents: they show by what is under them.)
    folders?.layout();
    const DOCS = ':scope > li[data-live^="doc:"]';
    const n = list.querySelectorAll(`${DOCS}:not([hidden])`).length,
      held = list.querySelectorAll(":scope > li.folder").length,
      q = find.query(),
      scope = list.dataset.scope ?? "all",
      within = scope == "all" ? "" : `[data-kind="${scope}"]`,
      m = list.querySelectorAll(`${DOCS}${within}:not(.miss, [hidden])`).length;
    const count = document.getElementById("documents-count")!;
    const of = (k: number) => k + (k == 1 ? " document" : " documents");
    count.textContent = q || within ? `${m} of ${of(n)}` : of(n);
    count.hidden = !n;
    list.hidden = !n && !held;
    document.querySelector<HTMLElement>(".labels")!.hidden = !m && (!held || !!q || !!within);
    document.querySelector<HTMLElement>("p.empty")!.hidden = !!n || !!held;
    const none = document.getElementById("documents-none")!;
    none.hidden = !n || !!m;
    none.textContent = q ? `No documents match “${q}”.` : scope == "mine" ? "No documents of your own." : "No documents shared with you.";
    findBox.hidden = !n && !q;
    if (scopeBox) scopeBox.hidden = !n;
  }
  // The requests for access (server/pages/documents.ts): Share gives the person the role "Can view", Decline gives none; both
  // are share_document, as an agent's are, and the request's row goes.
  for (const b of document.querySelectorAll<HTMLButtonElement>("ul.asks button")) {
    b.addEventListener("click", async () => {
      const row = b.closest("li")!;
      for (const x of row.querySelectorAll("button")) x.disabled = true;
      try {
        await runTool("share_document", {
          document: row.dataset.doc,
          login: row.dataset.login,
          role: b.classList.contains("share") ? "viewer" : "none",
        });
        const all = row.parentElement!;
        row.remove();
        if (!all.children.length) all.remove();
      } catch (err) {
        for (const x of row.querySelectorAll("button")) x.disabled = false;
        alert((err as Error).message);
      }
    });
  }
  // Every row, and the rows that change while the page is open: whoever changes them (another tab, an agent, someone
  // who shares one with you), the list follows (client/common/live-rows.ts). A row that comes in obeys the find box.
  const list = document.querySelector<HTMLElement>("ol.rows")!;
  const findBox = document.querySelector<HTMLInputElement>("input.find")!;
  const find = findRows(findBox, list, counted);
  // Folders, on /documents (its list is in their order): the other lists have none.
  const folders =
    list.dataset.liveOrder == "asc"
      ? docFolders({ list, icon: c.folder, close: c.close, query: () => find.query(), tree: loadTree })
      : null;
  // All, Mine, Shared with me: whose documents show (a row's data-kind; the list's CSS hides the rest, and a row that
  // comes in obeys it).
  const scopeBox = document.querySelector<HTMLElement>(".scope");
  for (const b of scopeBox?.querySelectorAll("button") ?? [])
    b.addEventListener("click", () => {
      for (const x of scopeBox!.querySelectorAll("button")) x.setAttribute("aria-pressed", String(x == b));
      list.dataset.scope = b.dataset.scope;
      counted();
    });
  for (const row of list.querySelectorAll<HTMLElement>(":scope > li[data-live]")) wire(row);
  // (The folders that were open are open, each with its count and its latest edit.)
  if (folders) counted();
  liveList(
    list,
    {
      wire: (row) => {
        wire(row);
        find.apply(row);
        times();
      },
      changed: counted,
      removing,
    },
    window.ergaView?.signal
  );
  // Changes made elsewhere (another tab, an agent) show here too: the open trees are read again when the tab comes back,
  // and every few seconds while it's in view. Quietly: never while someone is naming, moving or deleting something in one.
  const refreshOpen = () => {
    for (const [id, t] of trees) if (!document.getElementById("pages-" + id)?.hidden) t.refresh({ quiet: true });
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState == "visible") refreshOpen();
  });
  setInterval(() => {
    if (document.visibilityState == "visible") refreshOpen();
  }, 4000);
}
