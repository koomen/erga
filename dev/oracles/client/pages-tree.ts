// Erga Oracle for Client Pages Tree (client/pages/pages-tree.ts).
// Imported by dev/oracles/client/client-pages.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import type { Entry, TreeHandle, TreeOptions } from "../../../client/pages/pages-tree.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { flush, mountEnv } from "./admin-dom-harness.ts";
import { jsonRes, withPagesLock } from "./pages-settings.ts";

type PagesTreeMod = typeof import("../../../client/pages/pages-tree.ts");
let cachedTreeMod: PagesTreeMod | null = null;
async function getPagesTree(): Promise<PagesTreeMod> {
  if (cachedTreeMod) return cachedTreeMod;
  cachedTreeMod = await import("../../../client/pages/pages-tree.ts");
  return cachedTreeMod;
}

const TreeCaseSchema = Schema.Struct({
  scenario: Schema.Literals(["pure-and-nav", "edit-rename-delete", "move-drag-files", "errors-quiet-events"]),
  flag: Schema.Boolean,
});
type TreeHistory = typeof TreeCaseSchema.Type;

function makeEntries(): Entry[] {
  return [
    { path: "index.html", type: "page", title: "Home" },
    { path: "notes.html", type: "page", title: "Untitled" },
    { path: "about.html", type: "page", title: "About Us" },
    { path: "guide", type: "folder" },
    { path: "guide/index.html", type: "page", title: "Guide Home" },
    { path: "guide/intro.html", type: "page", title: "Intro" },
    { path: "archive", type: "folder" },
    { path: "style.css", type: "file" },
  ];
}

defineOracle({
  id: "client.pages.pages-tree",
  owns: ["client/pages/pages-tree.ts"],
  law: {
    id: "client-pages-tree-model-navigation-and-mutations",
    statement:
      "pages-tree pure helpers resolve pageAt, validate names via checkName (empty, slashes, leading dot, control chars, >120 chars, case-insensitive duplicates), normalize fileName, and synthesize parent folders in buildTree; mountTree sorts index.html first then folders/pages/files, enforces canEdit gating, supports keyboard navigation (Arrow/Home/End/Enter/Space/F2/Delete/Shift+F10/ContextMenu), optimistic inline new/rename/move/delete with rollback on server error, folder delete confirmation, drag-and-drop and Move-to menus with relative-link move warnings and external file drops, current-page follow(), quiet refresh deferral during interaction, and erga-tree window events.",
    authority: "client/pages/pages-tree.ts",
  },
  arbitrary: Arbitrary.schema(TreeCaseSchema),
  histories: {
    fixedSeeds: [4803, 4804],
    runs: 8,
    fixed: [
      { name: "tree-pure-and-nav-editable", enters: ["tree:pure", "tree:nav"], history: { scenario: "pure-and-nav", flag: true } },
      { name: "tree-pure-and-nav-readonly", enters: ["tree:pure", "tree:nav"], history: { scenario: "pure-and-nav", flag: false } },
      { name: "tree-edit-rename-delete-ok", enters: ["tree:edit"], history: { scenario: "edit-rename-delete", flag: true } },
      { name: "tree-edit-rename-delete-fail", enters: ["tree:edit"], history: { scenario: "edit-rename-delete", flag: false } },
      { name: "tree-move-drag-files-warn", enters: ["tree:move-drag"], history: { scenario: "move-drag-files", flag: true } },
      { name: "tree-move-drag-files-silent", enters: ["tree:move-drag"], history: { scenario: "move-drag-files", flag: false } },
      { name: "tree-errors-timeout-events", enters: ["tree:errors-events"], history: { scenario: "errors-quiet-events", flag: true } },
      { name: "tree-errors-generic-events", enters: ["tree:errors-events"], history: { scenario: "errors-quiet-events", flag: false } },
    ],
  },
  states: ["tree:pure", "tree:nav", "tree:edit", "tree:move-drag", "tree:errors-events"],
  model: (h: TreeHistory) => ({ scenario: h.scenario }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: TreeHistory, observe) => {
        const scenario = await withPagesLock(async () => {
          const docId = `doc-tree-${h.scenario}-${h.flag ? 1 : 0}`;
          let serverEntries: Entry[] = makeEntries();
          let canEditNow = h.scenario == "pure-and-nav" ? h.flag : true;
          let failTool: string | null = null;
          let failLsMode: "none" | "timeout" | "msg" | "nonError" = "none";
          const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
          const env = mountEnv({
            fetch: async (url, init) => {
              const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
              const args = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              toolCalls.push({ name, args });
              if (name == "ls") return jsonRes({ ok: true, result: { entries: serverEntries, canEdit: canEditNow } });
              return jsonRes({ ok: true, result: { entries: serverEntries } });
            },
          });

          try {
            const mod = await getPagesTree();
            const run: NonNullable<TreeOptions["run"]> = (async (name: string, args: Record<string, unknown>) => {
              toolCalls.push({ name, args });
              if (name == "ls" && failLsMode != "none") {
                if (failLsMode == "timeout") {
                  const err = new Error("timed out");
                  err.name = "TimeoutError";
                  throw err;
                }
                if (failLsMode == "msg") throw new Error("Server busy");
                throw "weird";
              }
              if (failTool == name) throw new Error(`Denied ${name}`);
              if (name == "ls") return { entries: serverEntries.map((e) => ({ ...e })), canEdit: canEditNow };
              if (name == "new") {
                const raw = String(args.path);
                const isDir = raw.endsWith("/");
                const p = isDir ? raw.slice(0, -1) : raw;
                serverEntries = [...serverEntries, { path: p, type: isDir ? "folder" : "page" }];
                return { entries: serverEntries.map((e) => ({ ...e })) };
              }
              if (name == "mv") {
                const from = String(args.from);
                const to = String(args.to);
                serverEntries = serverEntries.map((e) =>
                  e.path == from || e.path.startsWith(`${from}/`)
                    ? { path: to + e.path.slice(from.length), type: e.type } // server omits title while catching up!
                    : e
                );
                return { entries: serverEntries.map((e) => ({ ...e })) };
              }
              if (name == "rm") {
                const target = String(args.path);
                serverEntries = serverEntries.filter((e) => e.path != target && !e.path.startsWith(`${target}/`));
                return { entries: serverEntries.map((e) => ({ ...e })) };
              }
              return { entries: serverEntries };
            }) as unknown as NonNullable<TreeOptions["run"]>;

            const container = env.doc.createElement("div");
            env.body.append(container);

            // ============================================================ Scenario 1: pure-and-nav
            if (h.scenario == "pure-and-nav") {
              const entries = makeEntries();
              const pureOk =
                mod.pageAt(entries, "/ada/doc", "/ada/doc/") == "index.html" &&
                mod.pageAt(entries, "/ada/doc", "/ada/doc/about") == "about.html" &&
                mod.pageAt(entries, "/ada/doc", "/ada/doc/guide") == "guide/index.html" &&
                mod.pageAt(entries, "/ada/doc", "/ada/doc/missing") === null &&
                mod.fileName("Spring Notes.HTML", "page") == "spring-notes.html" &&
                mod.fileName("   ", "page") == "" &&
                mod.fileName(" My Folder ", "folder") == "My Folder" &&
                mod.checkName("", "folder", new Set()) == "Give the folder a name." &&
                mod.checkName(".html", "page", new Set()) == "Give the page a name, with a letter or a digit in it." &&
                mod.checkName("a/b", "folder", new Set()) == "A name can't have / or \\ in it." &&
                mod.checkName(".hidden", "folder", new Set()) == "A name can't start with a dot." &&
                mod.checkName("bad\x07name", "folder", new Set()) == "That name has characters it can't have." &&
                mod.checkName("a".repeat(121), "folder", new Set()) == "That name is too long." &&
                mod.checkName("Guide", "folder", new Set(["guide"]))?.includes("already a folder") === true &&
                mod.checkName("About.html", "page", new Set(["about.html"]))?.includes("already a page") === true &&
                mod.checkName("Guide", "folder", new Set(["guide"]), "guide") === null &&
                (() => {
                  const built = mod.buildTree([
                    { path: "/deep/sub/p.html/", type: "page", title: "P" },
                    { path: "deep/sub", type: "folder" },
                  ]);
                  return (
                    built.children.length == 1 &&
                    built.children[0]!.path == "deep" &&
                    built.children[0]!.children[0]!.path == "deep/sub" &&
                    built.children[0]!.children[0]!.children[0]!.title == "P"
                  );
                })();
              if (pureOk) observe("reach", "tree:pure");

              // Seed sessionStorage: flag=true seeds ["archive"] so archive starts open; flag=false seeds invalid JSON -> graceful fallback!
              sessionStorage.setItem(`erga:tree:${docId}`, h.flag ? JSON.stringify(["archive"]) : "{bad");
              const navs: Array<{ url: string; opts: { replace?: boolean; path?: string } }> = [];
              const changes: number[] = [];
              let renameRootCount = 0;
              let titleOverride: string | null = h.flag ? "Custom Notes" : null;
              const handle: TreeHandle = mod.mountTree(container as unknown as HTMLElement, {
                id: docId,
                base: "/ada/doc",
                editing: h.flag,
                query: h.flag ? "?user=ada" : "",
                rootTitle: "Doc Root",
                titleOf: (p) => (p == "notes.html" ? titleOverride : null),
                current: "guide/intro.html",
                onRenameRoot: () => {
                  renameRootCount++;
                },
                navigate: (url, opts) => navs.push({ url, opts }),
                onChange: (a) => changes.push(a.entries.length),
                initial: { entries: [{ path: "index.html", type: "page", title: "Home" }], canEdit: h.flag },
                run,
                label: "Doc pages",
              });
              // Initial snapshot rendered immediately before ls resolves; then flush ls!
              const initialRows = container.querySelectorAll(".et-row[data-path]").length;
              await flush();
              const allRows = () => container.querySelectorAll(".et-row[data-path]");
              const rowOf = (p: string) => container.querySelector(`.et-row[data-path="${p}"]`)!;
              // current="guide/intro.html" auto-opens "guide"! Order: index.html, archive, guide, guide/index.html, guide/intro.html, about.html, notes.html, style.css
              const order = allRows().map((r) => r.dataset.path);
              const orderOk =
                initialRows == 1 &&
                order.join(",") == "index.html,archive,guide,guide/index.html,guide/intro.html,about.html,notes.html,style.css" &&
                rowOf("index.html").querySelector(".et-name")!.textContent == "Doc Root" &&
                rowOf("notes.html").querySelector(".et-name")!.textContent == (h.flag ? "Custom Notes" : "Notes") && // "Untitled" ignored!
                rowOf("guide").getAttribute("aria-level") == "1" &&
                rowOf("guide/intro.html").getAttribute("aria-level") == "2" &&
                rowOf("guide/intro.html").getAttribute("style") == "--depth: 1" &&
                rowOf("guide/index.html").querySelector(".et-ext")!.textContent == "index.html" &&
                rowOf("style.css").querySelector(".et-ext") == null &&
                rowOf("index.html").draggable === false &&
                rowOf("about.html").draggable === h.flag &&
                rowOf("archive").getAttribute("aria-expanded") == String(h.flag) &&
                rowOf("guide/intro.html").getAttribute("aria-current") == "page" &&
                rowOf("guide").getAttribute("aria-expanded") == "true" &&
                container.querySelector(".et-foot")!.hidden === !h.flag &&
                changes.length >= 2;
              // Folder click toggles open state & persists to sessionStorage; Space toggles back!
              rowOf("archive").click();
              const toggledArchive =
                rowOf("archive").getAttribute("aria-expanded") == String(!h.flag) &&
                (JSON.parse(sessionStorage.getItem(`erga:tree:${docId}`) || "[]") as string[]).includes("archive") === !h.flag;
              rowOf("archive").bubble("keydown", { key: " " });
              const spaceToggledBack = rowOf("archive").getAttribute("aria-expanded") == String(h.flag);

              // Focus & roving tabindex + keyboard navigation: Home, End, ArrowUp, ArrowDown, ArrowLeft (parent + collapse), ArrowRight (expand + enter)
              handle.focus();
              const focusedCurrent = env.doc.activeElement == rowOf("guide/intro.html");
              rowOf("guide/intro.html").bubble("keydown", { key: "ArrowLeft" }); // goes up to guide!
              const leftToParent = env.doc.activeElement == rowOf("guide");
              rowOf("guide").bubble("keydown", { key: "ArrowLeft" }); // collapses guide!
              const collapsed =
                rowOf("guide").getAttribute("aria-expanded") == "false" &&
                !container.querySelector('.et-row[data-path="guide/intro.html"]');
              rowOf("guide").bubble("keydown", { key: "ArrowRight" }); // expands guide!
              const expanded = rowOf("guide").getAttribute("aria-expanded") == "true";
              rowOf("guide").bubble("keydown", { key: "ArrowRight" }); // moves into first child guide/index.html!
              const rightIntoChild = env.doc.activeElement == rowOf("guide/index.html");
              rowOf("guide/index.html").bubble("keydown", { key: "Home" });
              const atHome = env.doc.activeElement == rowOf("index.html");
              rowOf("index.html").bubble("keydown", { key: "End" });
              const atEnd = env.doc.activeElement == rowOf("style.css");
              rowOf("style.css").bubble("keydown", { key: "ArrowUp" });
              const upToNotes = env.doc.activeElement == rowOf("notes.html");
              rowOf("notes.html").bubble("keydown", { key: "ArrowDown" });
              const downToCss = env.doc.activeElement == rowOf("style.css");

              // Click / Enter on page, current page (no-op!), file (window.open), meta+Enter (new tab), folder toggle
              rowOf("about.html").click();
              const expectedAboutUrl = h.flag ? "/ada/doc/about?user=ada&edit" : "/ada/doc/about";
              rowOf("guide/intro.html").click(); // current page -> no-op!
              rowOf("style.css").click(); // non-page file -> window.open!
              rowOf("about.html").bubble("keydown", { key: "Enter", metaKey: true }); // new tab!
              rowOf("about.html").querySelector("a")!.click({ metaKey: true }); // browser handles cmd+click on link -> no nav call!
              rowOf("style.css").querySelector("a")!.click(); // clicking file <a> lets browser handle it -> no extra open!
              // F2 & Shift+F10 & rename act button on index.html -> onRenameRoot only when canEdit!
              rowOf("index.html").bubble("keydown", { key: "F2" });
              rowOf("index.html").bubble("keydown", { key: "F10", shiftKey: true });
              if (h.flag) rowOf("index.html").querySelector('[data-act="rename"]')!.click();
              // ContextMenu & Shift+F10 & second click on [data-act="more"] toggle menu closed!
              rowOf("about.html").bubble("contextmenu");
              const menuAfterCtx = env.body.querySelector(".et-menu") != null;
              if (h.flag) {
                // Click "Open in a new tab" from more menu -> opens window!
                env.body
                  .querySelectorAll('.et-menu [role="menuitem"]')
                  .find((b) => b.querySelector("span")?.textContent == "Open in a new tab")!
                  .click();
                // Click [data-act="more"] twice toggles menu open then closed!
                const moreBtn = rowOf("about.html").querySelector('[data-act="more"]')!;
                moreBtn.click();
                moreBtn.click();
              }
              const moreToggleClosed = env.body.querySelector(".et-menu") == null;
              rowOf("about.html").bubble("keydown", { key: "F10", shiftKey: true });
              const menuAfterShiftF10 = env.body.querySelector(".et-menu") != null;
              handle.closeMenu();
              // Handle mutators: setCurrent, setRootTitle, setBase, retitle, destroy
              titleOverride = "Retitled Notes";
              handle.retitle();
              handle.setCurrent("about.html");
              handle.setRootTitle("New Root");
              handle.setBase("/bob/doc");
              const mutatedOk =
                rowOf("notes.html").querySelector(".et-name")!.textContent == "Retitled Notes" &&
                rowOf("about.html").getAttribute("aria-current") == "page" &&
                rowOf("index.html").querySelector(".et-name")!.textContent == "New Root" &&
                rowOf("about.html").querySelector("a")!.href.startsWith("/bob/doc/about");

              // Empty peers state ("No other pages yet." vs "No other pages.")
              serverEntries = [{ path: "index.html", type: "page", title: "Home" }];
              await handle.refresh();
              const emptyNote = container.querySelector(".et-note")?.textContent ?? "";
              const emptyOk = emptyNote == (h.flag ? "No other pages yet." : "No other pages.");
              handle.destroy();
              const destroyedOk = container.children.length == 0;

              const navOk =
                orderOk &&
                toggledArchive &&
                spaceToggledBack &&
                focusedCurrent &&
                leftToParent &&
                collapsed &&
                expanded &&
                rightIntoChild &&
                atHome &&
                atEnd &&
                upToNotes &&
                downToCss &&
                navs.length == 1 &&
                navs[0]!.url == expectedAboutUrl &&
                env.navCalls.filter((c) => c.kind == "open").length == (h.flag ? 3 : 2) &&
                renameRootCount == (h.flag ? 3 : 0) &&
                menuAfterCtx === h.flag &&
                moreToggleClosed &&
                menuAfterShiftF10 === h.flag &&
                mutatedOk &&
                emptyOk &&
                destroyedOk;
              if (navOk) observe("reach", "tree:nav");
              return pureOk && navOk ? h.scenario : "bad";
            }

            // ============================================================ Scenario 2: edit-rename-delete
            if (h.scenario == "edit-rename-delete") {
              const navs: Array<{ url: string; opts: { replace?: boolean; path?: string } }> = [];
              const handle = mod.mountTree(container as unknown as HTMLElement, {
                id: docId,
                base: "/ada/doc",
                editing: true,
                current: "about.html",
                navigate: (url, opts) => navs.push({ url, opts }),
                run,
              });
              await flush();
              const rowOf = (p: string) => container.querySelector(`.et-row[data-path="${p}"]`);

              // Empty submit on new page cancels without calling new!
              handle.newPage();
              const inpEmpty = container.querySelector(".et-input")!;
              inpEmpty.value = "   ";
              inpEmpty.dispatch("input");
              inpEmpty.bubble("keydown", { key: "Enter" });
              await flush();
              const emptyCanceled = container.querySelector(".et-input") == null && !toolCalls.some((c) => c.name == "new");

              // 1. New page via handle.newPage(): invalid name shows inline error, typing clears error, Escape cancels, then valid commit!
              handle.newPage();
              const inp1 = container.querySelector(".et-input")!;
              inp1.value = "about"; // collides with about.html!
              inp1.dispatch("input");
              inp1.bubble("keydown", { key: "Enter" });
              await flush();
              const dupErrShown =
                container.querySelector(".et-msg.error")?.textContent.includes("already a page") === true &&
                container.querySelector(".et-input")?.getAttribute("aria-invalid") == "true";
              const inp1b = container.querySelector(".et-input")!;
              inp1b.value = "fresh-page";
              inp1b.dispatch("input"); // clears error & removes .et-msg!
              const errClearedOnInput = container.querySelector(".et-msg.error") == null && inp1b.getAttribute("aria-invalid") == null;
              inp1b.bubble("keydown", { key: "Escape" });
              const escCanceledNew = container.querySelector(".et-input") == null;

              // Commit new page via foot button (succeeds when flag=true, fails & keeps editing with error when flag=false!)
              failTool = h.flag ? null : "new";
              container.querySelectorAll(".et-add")[0]!.click();
              const inp2 = container.querySelector(".et-input")!;
              inp2.value = "Spring Plan";
              inp2.dispatch("input");
              inp2.bubble("keydown", { key: "Enter" });
              await flush();
              const newPageOk = h.flag
                ? rowOf("spring-plan.html") != null && toolCalls.some((c) => c.name == "new" && c.args.path == "spring-plan.html")
                : rowOf("spring-plan.html") == null && container.querySelector(".et-msg.error")?.textContent == "Denied new";
              if (!h.flag) container.querySelector(".et-input")!.bubble("keydown", { key: "Escape" });

              // 2. New folder inside "guide" via folder's "+" act button -> sends trailing "/"!
              failTool = null;
              rowOf("guide")!.querySelector('[data-act="add"]')!.click();
              const addMenuBtns = env.body.querySelectorAll('.et-menu [role="menuitem"]');
              addMenuBtns[1]!.click(); // "New folder"
              const inpDir = container.querySelector(".et-input")!;
              inpDir.value = "specs";
              inpDir.dispatch("input");
              inpDir.bubble("keydown", { key: "Enter" });
              await flush();
              const newFolderOk = rowOf("guide/specs") != null && toolCalls.some((c) => c.name == "new" && c.args.path == "guide/specs/");

              // 3. Rename current page "about.html" -> unchanged cancels; valid rename calls mv, preserves title, follows URL with replace!
              rowOf("about.html")!.bubble("keydown", { key: "F2" });
              const renSame = container.querySelector(".et-input")!;
              renSame.bubble("keydown", { key: "Enter" }); // unchanged -> closes without mv!
              const unchangedNoop = !toolCalls.some((c) => c.name == "mv");
              failTool = h.flag ? null : "mv";
              rowOf("about.html")!.bubble("keydown", { key: "F2" });
              const renInp = container.querySelector(".et-input")!;
              renInp.value = "Team Info";
              renInp.dispatch("input");
              // Test blur-commits!
              env.doc.activeElement = env.body;
              renInp.dispatch("blur");
              await env.clock.advance(10);
              let renameOk: boolean;
              if (h.flag) {
                renameOk =
                  rowOf("team-info.html") != null &&
                  rowOf("team-info.html")!.querySelector(".et-name")!.textContent == "About Us" && // title preserved across mv!
                  navs.some((n) => n.url == "/ada/doc/team-info?edit" && n.opts.replace === true);
              } else {
                const errShown = container.querySelector(".et-msg.error")?.textContent == "Denied mv";
                container.querySelector(".et-input")!.bubble("keydown", { key: "Escape" });
                renameOk = errShown && rowOf("about.html") != null && rowOf("team-info.html") == null;
              }

              // 4. Delete page directly (Delete key on index.html is blocked; on notes.html calls rm)
              //    Delete folder asks inline confirmation with nested page count ("and the 2 pages in it"), Cancel/Escape abort, Delete removes!
              failTool = null;
              rowOf("index.html")!.bubble("keydown", { key: "Delete" });
              const rootDeleteBlocked = !toolCalls.some((c) => c.name == "rm");
              rowOf("notes.html")!.bubble("keydown", { key: "Delete" });
              await flush();
              const pageDeleted = rowOf("notes.html") == null && toolCalls.some((c) => c.name == "rm" && c.args.path == "notes.html");

              // Empty folder delete confirm says no page count ("Delete the folder “archive”?"); Cancel it!
              rowOf("archive")!.bubble("keydown", { key: "Delete" });
              await flush();
              const emptyDirConfirmOk = container.querySelector(".et-confirm")?.textContent == "Delete the folder “archive”?";
              container.querySelectorAll(".et-row.confirm .et-btn")[0]!.click();

              // Folder delete confirm: shows count of pages inside "guide" (2 pages!), Escape cancels, Delete key -> confirm -> Delete removes!
              rowOf("guide")!.bubble("keydown", { key: "Backspace" });
              await flush();
              const confirmText = container.querySelector(".et-confirm")?.textContent ?? "";
              const confirmCountOk = confirmText.includes("Delete the folder “guide” and the 2 pages in it?");
              container.querySelector(".et-row.confirm")!.bubble("keydown", { key: "Escape" });
              const confirmEscaped = container.querySelector(".et-row.confirm") == null && rowOf("guide") != null;
              // Re-open confirm & click Cancel, then re-open & click Delete
              rowOf("guide")!.bubble("keydown", { key: "Delete" });
              await flush();
              container.querySelectorAll(".et-row.confirm .et-btn")[0]!.click(); // Cancel
              const confirmCanceled = container.querySelector(".et-row.confirm") == null;
              failTool = h.flag ? null : "rm";
              rowOf("guide")!.bubble("keydown", { key: "Delete" });
              await flush();
              container.querySelector(".et-row.confirm .et-btn.danger")!.click(); // Delete!
              await flush();
              const folderDeleteOk = h.flag
                ? rowOf("guide") == null
                : rowOf("guide") != null && container.querySelector(".et-banner span")?.textContent == "Denied rm";

              handle.destroy();
              const editOk =
                emptyCanceled &&
                dupErrShown &&
                errClearedOnInput &&
                escCanceledNew &&
                newPageOk &&
                newFolderOk &&
                unchangedNoop &&
                renameOk &&
                rootDeleteBlocked &&
                pageDeleted &&
                emptyDirConfirmOk &&
                confirmCountOk &&
                confirmEscaped &&
                confirmCanceled &&
                folderDeleteOk;
              if (editOk) observe("reach", "tree:edit");
              return editOk ? h.scenario : "bad";
            }

            // ============================================================ Scenario 3: move-drag-files
            if (h.scenario == "move-drag-files") {
              const fileEvents: string[] = [];
              const navs: Array<{ url: string; opts: { replace?: boolean; path?: string } }> = [];
              const handle = mod.mountTree(container as unknown as HTMLElement, {
                id: docId,
                base: "/ada/doc",
                editing: true,
                current: "guide/intro.html",
                navigate: (url, opts) => navs.push({ url, opts }),
                hasRelativeLinks: () => h.flag,
                files: {
                  over: (dir) => fileEvents.push(`over:${dir}`),
                  drop: (dir) => fileEvents.push(`drop:${dir}`),
                  with: (list) => [...list, { path: "guide/pending.png", type: "file" }],
                  mark: (r, p) => {
                    if (p == "guide/pending.png") r.classList.add("pending");
                  },
                },
                run,
              });
              await flush();
              const rowOf = (p: string) => container.querySelector(`.et-row[data-path="${p}"]`)!;

              // Pending file from opts.files.with + mark!
              const pendingOk = rowOf("guide/pending.png")?.classList.contains("pending") === true;

              // Move via "More" menu -> "Move page to…" -> "archive" (moving guide/intro.html into archive keeps same depth? Wait: guide/intro.html -> archive/intro.html is same parent depth, move about.html -> archive/about.html changes depth -> warnMoved!)
              const aboutMore = rowOf("about.html").querySelector('[data-act="more"]')!;
              aboutMore.click();
              const moreItems = env.body.querySelectorAll('.et-menu [role="menuitem"]');
              moreItems.find((b) => b.querySelector("span")?.textContent.includes("Move page to…"))!.click();
              const moveTargets = env.body.querySelectorAll('.et-menu [role="menuitem"]');
              moveTargets.find((b) => b.querySelector("span")?.textContent.includes("archive"))!.click();
              await flush();
              const bannerText = container.querySelector(".et-banner span")?.textContent ?? "";
              const movedByMenuOk =
                container.querySelector('.et-row[data-path="archive/about.html"]') != null &&
                (h.flag
                  ? bannerText.includes("Moved.") && container.querySelector(".et-banner")!.classList.contains("note")
                  : bannerText == "");

              // Collision on move: add "archive/notes.html" then drag "notes.html" onto "archive" -> refusal banner, no mv!
              serverEntries.push({ path: "archive/notes.html", type: "page" });
              await handle.refresh();
              const dt = { types: ["text/plain"], setData() {}, effectAllowed: "", dropEffect: "" };
              const mvBeforeCollision = toolCalls.filter((c) => c.name == "mv").length;
              rowOf("notes.html").bubble("dragstart", { dataTransfer: dt });
              env.flushRaf();
              const draggingClassOk = rowOf("notes.html").classList.contains("dragging");
              rowOf("archive").bubble("dragover", { dataTransfer: dt });
              const dropHighlightOk = rowOf("archive").classList.contains("drop");
              rowOf("archive").bubble("drop", { dataTransfer: dt });
              await flush();
              const collisionOk =
                draggingClassOk &&
                dropHighlightOk &&
                toolCalls.filter((c) => c.name == "mv").length == mvBeforeCollision &&
                (container.querySelector(".et-banner span")?.textContent.includes("already") ?? false);

              // Drag "guide/intro.html" onto foot (top level -> follow() updates current URL to /ada/doc/intro?edit!)
              const dt2 = { types: ["text/plain"], setData() {}, effectAllowed: "", dropEffect: "" };
              rowOf("guide/intro.html").bubble("dragstart", { dataTransfer: dt2 });
              container.querySelector(".et-foot")!.bubble("dragover", { dataTransfer: dt2 });
              const footDropOk = container.querySelector(".et-foot")!.classList.contains("drop");
              container.querySelector(".et-foot")!.bubble("drop", { dataTransfer: dt2 });
              await flush();
              rowOf("index.html").bubble("dragend");
              const dragToRootOk =
                footDropOk &&
                container.querySelector('.et-row[data-path="intro.html"]') != null &&
                navs.some((n) => n.url == "/ada/doc/intro?edit" && n.opts.replace === true);

              // External computer file dragover & drop -> delegates to opts.files.over & opts.files.drop!
              const fileDt = { types: ["Files"], setData() {} };
              rowOf("archive").bubble("dragover", { dataTransfer: fileDt });
              rowOf("archive").bubble("drop", { dataTransfer: fileDt });
              const filesDragOk = fileEvents.join(",") == "over:archive,drop:archive";

              // Drag folder "guide" into "archive" -> folder warnMoved ("The pages in “guide”...") + dragstart blocked on index.html + dragleave clears .drop!
              rowOf("index.html").bubble("dragstart", { dataTransfer: dt });
              const rootNotDraggable = !rowOf("index.html").classList.contains("dragging");
              const dt3 = { types: ["text/plain"], setData() {}, effectAllowed: "", dropEffect: "" };
              rowOf("guide").bubble("dragstart", { dataTransfer: dt3 });
              rowOf("archive").bubble("dragover", { dataTransfer: dt3 });
              container.querySelector(".et")!.dispatch("dragleave", { relatedTarget: env.body });
              const dragLeaveCleared = !rowOf("archive").classList.contains("drop");
              rowOf("archive").bubble("drop", { dataTransfer: dt3 });
              await flush();
              const folderMovedBanner = container.querySelector(".et-banner span")?.textContent ?? "";
              const folderMoveOk =
                rootNotDraggable &&
                dragLeaveCleared &&
                container.querySelector('.et-row[data-path="archive/guide"]') != null &&
                (h.flag ? folderMovedBanner.includes("The pages in “guide”") : folderMovedBanner == "");

              handle.destroy();
              const moveDragOk = pendingOk && movedByMenuOk && collisionOk && dragToRootOk && filesDragOk && folderMoveOk;
              if (moveDragOk) observe("reach", "tree:move-drag");
              return moveDragOk ? h.scenario : "bad";
            }

            // ============================================================ Scenario 4: errors-quiet-events
            failLsMode = h.flag ? "timeout" : "nonError";
            const handle = mod.mountTree(container as unknown as HTMLElement, {
              id: docId,
              base: "/ada/doc",
              editing: true,
              current: "guide/intro.html",
              run,
            });
            // Calling focus() before ls resolves sets wantFocus -> focuses current row once ls succeeds!
            handle.focus();
            await flush();
            const errBanner = container.querySelector(".et-banner")!;
            const expectedErr = h.flag
              ? "The server didn't answer. Try again in a moment."
              : "Couldn't reach the server. Check your connection and try again.";
            const loadErrOk = !errBanner.hidden && errBanner.querySelector("span")?.textContent == expectedErr;

            // Click "Try again" -> reloads cleanly and honors wantFocus!
            failLsMode = "none";
            errBanner.querySelector("button")!.click();
            await flush();
            const retryOk =
              container.querySelector('.et-row[data-path="guide/intro.html"]') != null &&
              env.doc.activeElement == container.querySelector('.et-row[data-path="guide/intro.html"]');

            // Delete current page with default navigator (no opts.navigate) -> follow() calls location.replace("/ada/doc?edit")!
            container.querySelector('.et-row[data-path="guide/intro.html"]')!.bubble("keydown", { key: "Delete" });
            await flush();
            const defaultFollowOk = env.navCalls.some((c) => c.kind == "replace" && c.url == "/ada/doc?edit");
            // Restore guide/intro.html for remote event tests
            serverEntries = makeEntries();
            handle.setCurrent("guide/intro.html");
            await handle.refresh();

            // Quiet refresh while editing defers until editing closes, then catches up!
            handle.newPage();
            const lsBeforeQuiet = toolCalls.filter((c) => c.name == "ls").length;
            await handle.refresh({ quiet: true });
            const deferredWhileEditing = toolCalls.filter((c) => c.name == "ls").length == lsBeforeQuiet;
            container.querySelector(".et-input")!.bubble("keydown", { key: "Escape" });
            await flush();
            const caughtUpAfterEdit = toolCalls.filter((c) => c.name == "ls").length == lsBeforeQuiet + 1;

            // Window "erga-tree" event: remote move rekeys open folder & current page, remote delete clears current page!
            const lsBeforeEvt = toolCalls.filter((c) => c.name == "ls").length;
            serverEntries = serverEntries.map((e) =>
              e.path == "guide" || e.path.startsWith("guide/") ? { ...e, path: `handbook${e.path.slice("guide".length)}` } : e
            );
            env.winEl.dispatch("erga-tree", { detail: { moved: { from: "guide", to: "handbook" } } });
            await flush();
            const remoteMovedOk =
              toolCalls.filter((c) => c.name == "ls").length == lsBeforeEvt + 1 &&
              container.querySelector('.et-row[data-path="handbook/intro.html"]')?.getAttribute("aria-current") == "page";

            serverEntries = serverEntries.filter((e) => e.path != "handbook/intro.html");
            env.winEl.dispatch("erga-tree", { detail: { deleted: "handbook/intro.html" } });
            await flush();
            const remoteDeletedOk = container.querySelector('[aria-current="page"]') == null;

            handle.destroy();
            const eventsOk =
              loadErrOk && retryOk && defaultFollowOk && deferredWhileEditing && caughtUpAfterEdit && remoteMovedOk && remoteDeletedOk;
            if (eventsOk) observe("reach", "tree:errors-events");
            return eventsOk ? h.scenario : "bad";
          } finally {
            env.restore();
          }
        });
        observe("tree", { scenario });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "tree")?.value;
    return differs("client-pages-tree-model-navigation-and-mutations", "tree", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "root-delete-allowed-caught",
      law: "client-pages-tree-model-navigation-and-mutations",
      history: "tree-edit-rename-delete-ok",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "tree" ? { ...o, value: { scenario: "bad" } } : o)),
    },
  ],
});
