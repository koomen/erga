// Erga Oracle for Client Pages Head Dialog & Pages Tree Menu/Style:
//   - client/pages/page-head.ts
//   - client/pages/pages-tree-style.ts
//   - client/pages/pages-tree-menu.ts
// Imported by dev/oracles/client/client-pages.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { openPageHead } from "../../../client/pages/page-head.ts";
import { createTreeMenu, el, injectStyle, type MenuItem, svg } from "../../../client/pages/pages-tree-menu.ts";
import { ICONS, STYLE } from "../../../client/pages/pages-tree-style.ts";
import type { PageHead } from "../../../shared/page-head.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { flush, mountEnv } from "./admin-dom-harness.ts";
import { jsonRes, withPagesLock } from "./pages-settings.ts";

const HeadMenuCaseSchema = Schema.Struct({
  canEdit: Schema.Boolean,
  failSave: Schema.Boolean,
  nearBottom: Schema.Boolean,
  useDefaultFiles: Schema.Boolean,
});
type HeadMenuHistory = typeof HeadMenuCaseSchema.Type;

defineOracle({
  id: "client.pages.page-head-and-tree-menu",
  owns: ["client/pages/page-head.ts", "client/pages/pages-tree-style.ts", "client/pages/pages-tree-menu.ts"],
  law: {
    id: "client-pages-head-dialog-and-tree-menu-safety",
    statement:
      "openPageHead injects #ph-style once, removes prior dialogs, treats Untitled as blank with docTitle fallback, updates tab/card/character-count previews (escaping quotes/backslashes in backgroundImage), disables inputs and Save when !canEdit or unchanged, sends only changed fields to set_head, and removes the dialog on cancel/close/backdrop/save; pages-tree-style exports all 10 SVG icons and tree CSS; createTreeMenu copies theme CSS variables, clamps and flips menu coordinates inside the viewport, supports Arrow/Home/End/Escape/Tab navigation with row refocus on keyboard dismiss, closes on outside pointerdown/scroll/resize/blur, and cleans up global listeners on destroy.",
    authority: "client/pages/page-head.ts, client/pages/pages-tree-style.ts, client/pages/pages-tree-menu.ts",
  },
  arbitrary: Arbitrary.schema(HeadMenuCaseSchema),
  histories: {
    fixedSeeds: [4801, 4802],
    runs: 8,
    fixed: [
      {
        name: "head-editable-save-ok-menu-top",
        enters: ["ph:style-and-icons", "ph:head-dialog", "ph:tree-menu"],
        history: { canEdit: true, failSave: false, nearBottom: false, useDefaultFiles: false },
      },
      {
        name: "head-editable-save-fail-menu-bottom-flip",
        enters: ["ph:style-and-icons", "ph:head-dialog", "ph:tree-menu"],
        history: { canEdit: true, failSave: true, nearBottom: true, useDefaultFiles: true },
      },
      {
        name: "head-readonly-disabled-menu-near-bottom",
        enters: ["ph:style-and-icons", "ph:head-dialog", "ph:tree-menu"],
        history: { canEdit: false, failSave: false, nearBottom: true, useDefaultFiles: false },
      },
    ],
  },
  states: ["ph:style-and-icons", "ph:head-dialog", "ph:tree-menu"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: HeadMenuHistory, observe) => {
        const ok = await withPagesLock(async () => {
          const calls: Array<{ name: string; body: Record<string, unknown> }> = [];
          let holdSave: (() => void) | null = null;
          const env = mountEnv({
            fetch: async (url, init) => {
              const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
              const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              calls.push({ name, body });
              if (name == "set_head" && holdSave) {
                await new Promise<void>((r) => {
                  const done = holdSave!;
                  holdSave = () => {
                    done();
                    r();
                  };
                });
              }
              if (h.failSave) return jsonRes({ ok: false, error: "Save rejected" }, 403);
              return jsonRes({ ok: true, result: { head: { title: body.title ?? "T", description: body.description } } });
            },
          });
          try {
            // 1. pages-tree-style.ts + injectStyle() idempotency + el() + svg()
            const iconKeys = Object.keys(ICONS).sort();
            const expectedIcons = ["chevron", "file", "folder", "folderOpen", "more", "newFolder", "newPage", "page", "pencil", "plus"];
            const iconsOk =
              iconKeys.join(",") == expectedIcons.join(",") &&
              Object.values(ICONS).every((s) => s.startsWith("<svg ") && s.includes('aria-hidden="true"')) &&
              STYLE.includes(".et-menu") &&
              STYLE.includes(".et-row");
            injectStyle();
            injectStyle(); // idempotent: only 1 style tag!
            const styleTags = env.head.querySelectorAll("#erga-tree-style");
            const styleInjectedOk = styleTags.length == 1 && styleTags[0]!.textContent == STYLE;
            const builtEl = el(
              "div",
              { className: "demo", role: "region", "aria-label": "Demo", style: "--depth: 2", dataset: { foo: "bar" } },
              svg(ICONS.page),
              "hello"
            ) as unknown as ReturnType<typeof env.doc.createElement>;
            const helperOk =
              iconsOk &&
              styleInjectedOk &&
              builtEl.className == "demo" &&
              builtEl.getAttribute("role") == "region" &&
              builtEl.getAttribute("aria-label") == "Demo" &&
              builtEl.getAttribute("style") == "--depth: 2" &&
              builtEl.dataset.foo == "bar" &&
              builtEl.children[0]?.tag == "svg" &&
              builtEl.textContent == "hello";
            if (helperOk) observe("reach", "ph:style-and-icons");

            // 2. page-head.ts (openPageHead)
            const savedHeads: PageHead[] = [];
            openPageHead({
              docId: "doc-ph",
              page: "blog/post.html",
              head: { title: "Untitled", description: "Initial desc", icon: "", image: "" },
              docTitle: "My Site",
              images: ["logo.png", "hero.webp"],
              canEdit: h.canEdit,
              files: h.useDefaultFiles ? "" : "/d/doc-ph/doc/",
              onSaved: (head) => savedHeads.push(head),
            });
            // Re-opening replaces the first dialog cleanly and injects #ph-style only once!
            openPageHead({
              docId: "doc-ph",
              page: "blog/post.html",
              head: { title: "Untitled", description: "Initial desc", icon: "", image: "" },
              docTitle: "My Site",
              images: ["logo.png", "hero.webp"],
              canEdit: h.canEdit,
              files: h.useDefaultFiles ? "" : "/d/doc-ph/doc/",
              onSaved: (head) => savedHeads.push(head),
            });
            const phStyles = env.head.querySelectorAll("#ph-style");
            const dialogs = env.body.querySelectorAll("#erga-page-head");
            const d = dialogs[0]!;
            const q = (sel: string) => d.querySelector(sel)!;
            const titleIn = q("#ph-title");
            const descIn = q("#ph-description");
            const iconIn = q("#ph-icon");
            const imageIn = q("#ph-image");
            const saveBtn = q(".ph-save");
            const statusEl = q(".ph-status");

            const initHeadOk =
              phStyles.length == 1 &&
              dialogs.length == 1 &&
              d.modalOpen &&
              d.getAttribute("aria-labelledby") == "ph-heading" &&
              descIn.tag == "textarea" &&
              titleIn.getAttribute("spellcheck") == "true" &&
              titleIn.getAttribute("list") == null &&
              iconIn.getAttribute("spellcheck") == "false" &&
              iconIn.getAttribute("list") == "ph-images" &&
              imageIn.getAttribute("list") == "ph-images" &&
              titleIn.selected &&
              titleIn.value == "" && // "Untitled" stripped!
              titleIn.placeholder == "My Site" &&
              descIn.value == "Initial desc" &&
              q(".ph-file").textContent == "blog/post.html" &&
              q(".ph-host").textContent == "example.com" &&
              q(".ph-tab-title").textContent == "My Site" &&
              q(".ph-title").textContent == "My Site" &&
              q(".ph-desc").textContent == "Initial desc" &&
              q(".ph-icon").innerHTML.includes("ph-noicon") &&
              q(".ph-pic").textContent == "No link picture" &&
              q(".ph-pic").style.backgroundImage == "" &&
              q("#ph-title-count").textContent == "" &&
              q("#ph-description-count").textContent == "12 / 160" &&
              !q("#ph-description-count").classList.contains("long") &&
              q("#ph-images").querySelectorAll("option").length == 2 &&
              saveBtn.disabled === true &&
              titleIn.disabled === !h.canEdit &&
              descIn.disabled === !h.canEdit &&
              iconIn.disabled === !h.canEdit &&
              imageIn.disabled === !h.canEdit &&
              statusEl.textContent == (h.canEdit ? "" : "Only its editors can change these.");

            let headInteractionOk = false;
            if (!h.canEdit) {
              // Submitting when disabled is a no-op; inner click does NOT close; backdrop click closes & removes dialog!
              q("form").dispatch("submit");
              await flush();
              const innerClickStays = (() => {
                d.dispatch("click", { target: q(".ph-file") });
                return d.isConnected;
              })();
              d.dispatch("click", { target: d });
              headInteractionOk = calls.length == 0 && innerClickStays && !d.isConnected;
            } else {
              // Exact boundary 60 chars is NOT .long; 61 chars IS .long!
              titleIn.value = "A".repeat(60);
              titleIn.dispatch("input");
              const exact60NotLong = q("#ph-title-count").textContent == "60 / 60" && !q("#ph-title-count").classList.contains("long");
              // Edit title (> 60 chars -> .long!), description (> 160 chars -> .long!), icon, and image with quote/backslash escaping
              const longTitle = "A".repeat(61);
              const longDesc = "B".repeat(161);
              titleIn.value = `  ${longTitle}  `;
              titleIn.dispatch("input");
              descIn.value = longDesc;
              descIn.dispatch("input");
              iconIn.value = "logo.png";
              iconIn.dispatch("input");
              imageIn.value = 'data:image/svg+xml,"\\';
              imageIn.dispatch("input");
              const baseUrl = h.useDefaultFiles ? "https://example.com/" : "/d/doc-ph/doc/";
              const previewUpdatedOk =
                exact60NotLong &&
                q(".ph-tab-title").textContent == longTitle &&
                q(".ph-title").textContent == longTitle &&
                q("#ph-title-count").textContent == "61 / 60" &&
                q("#ph-title-count").classList.contains("long") &&
                q("#ph-description-count").textContent == "161 / 160" &&
                q("#ph-description-count").classList.contains("long") &&
                q(".ph-icon").innerHTML.includes(`${baseUrl}blog/logo.png`) &&
                String(q(".ph-pic").style.backgroundImage) == 'url("data:image/svg+xml,\\"\\\\")' &&
                q(".ph-pic").textContent == "" &&
                saveBtn.disabled === false;

              // Reset title/icon/image back to initial so ONLY description changed -> verify diff payload!
              titleIn.value = "";
              iconIn.value = "";
              imageIn.value = "";
              descIn.value = "Updated summary";
              descIn.dispatch("input");
              const diffReadyOk = !saveBtn.disabled && !q("#ph-description-count").classList.contains("long");

              // Submit with held fetch to observe "Saving…" and disabled Save button!
              let released = false;
              holdSave = () => {
                released = true;
              };
              q("form").dispatch("submit");
              await flush(4);
              const savingStateOk = saveBtn.disabled === true && statusEl.textContent == "Saving…" && !statusEl.classList.contains("error");
              (holdSave as () => void)();
              holdSave = null;
              await flush();
              const setCall = calls.find((c) => c.name == "set_head");
              const onlyChangedKeys = setCall ? Object.keys(setCall.body).sort().join(",") == "description,document,path" : false;
              const postSaveOk = h.failSave
                ? statusEl.classList.contains("error") &&
                  statusEl.textContent == "Couldn't save: Save rejected" &&
                  saveBtn.disabled === false &&
                  d.isConnected &&
                  savedHeads.length == 0
                : !d.isConnected && savedHeads.length == 1;
              // Re-submitting after an error clears .error class while saving!
              let clearedErrOk = true;
              if (h.failSave) {
                holdSave = () => {};
                q("form").dispatch("submit");
                await flush(4);
                clearedErrOk = !statusEl.classList.contains("error") && statusEl.textContent == "Saving…";
                (holdSave as () => void)();
                holdSave = null;
                await flush();
              }

              // Close button & Cancel button on fresh dialogs
              if (d.isConnected) q(".ph-cancel").click();
              const cancelRemoved = !d.isConnected;
              openPageHead({
                docId: "doc-ph",
                page: "index.html",
                head: {},
                docTitle: "Doc",
                images: [],
                canEdit: true,
                files: "/d/doc-ph/doc/",
                onSaved: () => {},
              });
              const d2 = env.doc.getElementById("erga-page-head")!;
              d2.querySelector(".ph-close")!.click();
              const closeRemoved = !d2.isConnected;
              headInteractionOk =
                previewUpdatedOk &&
                diffReadyOk &&
                released &&
                savingStateOk &&
                onlyChangedKeys &&
                postSaveOk &&
                clearedErrOk &&
                cancelRemoved &&
                closeRemoved;
            }
            const headOk = initHeadOk && headInteractionOk;
            if (headOk) observe("reach", "ph:head-dialog");

            // 3. pages-tree-menu.ts (createTreeMenu)
            const root = env.doc.createElement("div");
            root.style["--bg"] = "#fff";
            root.style["--fg"] = "#111";
            const rowEl = env.doc.createElement("div");
            rowEl.className = "et-row";
            const anchor = env.doc.createElement("button");
            anchor.rect = h.nearBottom
              ? { top: 700, left: 980, right: 1020, bottom: 730, width: 40, height: 30 }
              : { top: 40, left: 20, right: 60, bottom: 70, width: 40, height: 30 };
            rowEl.append(anchor);
            root.append(rowEl);
            env.body.append(root);

            let closedCount = 0;
            const ran: string[] = [];
            const tm = createTreeMenu(root as unknown as HTMLElement, () => {
              closedCount++;
            });
            const items: MenuItem[] = [
              { head: "Move to" },
              { label: "Top level", icon: ICONS.page, run: () => ran.push("top") },
              { label: "Subfolder", icon: ICONS.folder, depth: 2, run: () => ran.push("sub") },
              "-",
              { label: "Delete", danger: true, run: () => ran.push("del") },
            ];
            tm.open(anchor as unknown as HTMLElement, items);
            const menuEl = env.body.querySelector(".et-menu")!;
            const menuBtns = menuEl.querySelectorAll('[role="menuitem"]');
            const expectedLeft = h.nearBottom ? "832px" : "12px"; // Math.max(12, Math.min(a.right - 180, 1024 - 180 - 12))
            const expectedTop = h.nearBottom ? "576px" : "74px"; // nearBottom: 730+4+120=854 > 756 -> 700-4-120=576
            const openedMenuOk =
              tm.isOpen() &&
              tm.isAnchor(anchor as unknown as HTMLElement) &&
              menuEl.getAttribute("role") == "menu" &&
              anchor.getAttribute("aria-expanded") == "true" &&
              rowEl.classList.contains("menu-open") &&
              menuEl.style["--bg"] == "#fff" &&
              menuEl.style["--fg"] == "#111" &&
              menuEl.style["--soft"] === undefined &&
              menuEl.style.left == expectedLeft &&
              menuEl.style.top == expectedTop &&
              menuEl.querySelector(".et-menu-head")?.textContent == "Move to" &&
              menuEl.querySelector("hr") != null &&
              menuBtns.length == 3 &&
              menuBtns[0]!.tag == "button" &&
              menuBtns[0]!.type == "button" &&
              !menuBtns[0]!.classList.contains("danger") &&
              menuBtns[0]!.getAttribute("style") == null &&
              menuBtns[0]!.querySelector("svg") != null &&
              menuBtns[1]!.getAttribute("style") == "--depth: 2" &&
              menuBtns[2]!.classList.contains("danger") &&
              menuBtns[2]!.querySelector("svg") == null &&
              env.doc.activeElement == menuBtns[0];

            // Unhandled key does NOT close menu; ArrowDown/ArrowUp/Home/End wrap; Escape closes & refocuses row!
            menuEl.dispatch("keydown", { key: "x" });
            const unhandledKeyStayed = tm.isOpen();
            menuEl.dispatch("keydown", { key: "ArrowDown" });
            const at1 = env.doc.activeElement == menuBtns[1];
            menuEl.dispatch("keydown", { key: "End" });
            const atLast = env.doc.activeElement == menuBtns[2];
            menuEl.dispatch("keydown", { key: "ArrowDown" });
            const wrapped0 = env.doc.activeElement == menuBtns[0];
            menuEl.dispatch("keydown", { key: "ArrowUp" });
            const wrappedLast = env.doc.activeElement == menuBtns[2];
            menuEl.dispatch("keydown", { key: "Home" });
            const atHome = env.doc.activeElement == menuBtns[0];
            const escEv = menuEl.dispatch("keydown", { key: "Escape" });
            const escClosedOk =
              escEv.defaultPrevented &&
              escEv.stopped &&
              !tm.isOpen() &&
              !tm.isAnchor(anchor as unknown as HTMLElement) &&
              anchor.getAttribute("aria-expanded") == "false" &&
              !rowEl.classList.contains("menu-open") &&
              env.doc.activeElement == rowEl &&
              closedCount == 1;

            // Re-open -> click item closes & calls run(); re-open -> Tab closes & refocuses row;
            // re-open -> inside scroll & anchor pointerdown keep open, outside scroll/pointerdown/resize/blur close;
            // destroy() detaches all global listeners!
            tm.open(anchor as unknown as HTMLElement, items);
            env.body.querySelectorAll('.et-menu [role="menuitem"]')[1]!.click();
            const clickRanOk = !tm.isOpen() && ran.join(",") == "sub" && closedCount == 2;

            tm.open(anchor as unknown as HTMLElement, items);
            env.body.querySelector(".et-menu")!.dispatch("keydown", { key: "Tab" });
            const tabClosedOk = !tm.isOpen() && env.doc.activeElement == rowEl;

            tm.open(anchor as unknown as HTMLElement, items);
            const m3 = env.body.querySelector(".et-menu")!;
            env.winEl.dispatch("scroll", { target: m3 });
            const insideScrollStayed = tm.isOpen();
            env.docEl.dispatch("pointerdown", { target: anchor });
            const anchorPtrStayed = tm.isOpen();
            env.docEl.dispatch("pointerdown", { target: root });
            // Outside pointerdown closes WITHOUT refocusing rowEl!
            const outsidePtrClosed = !tm.isOpen() && env.doc.activeElement != rowEl;

            tm.open(anchor as unknown as HTMLElement, items);
            env.winEl.dispatch("scroll", { target: root });
            const outsideScrollClosed = !tm.isOpen();

            tm.open(anchor as unknown as HTMLElement, items);
            env.winEl.dispatch("resize");
            const resizeClosed = !tm.isOpen();

            tm.open(anchor as unknown as HTMLElement, items);
            env.winEl.dispatch("blur");
            const blurClosed = !tm.isOpen();

            tm.open(anchor as unknown as HTMLElement, items);
            tm.destroy();
            const closedBeforeDestroy = closedCount;
            env.winEl.dispatch("resize");
            const destroyOk = !tm.isOpen() && closedCount == closedBeforeDestroy;

            const menuOk =
              openedMenuOk &&
              unhandledKeyStayed &&
              at1 &&
              atLast &&
              wrapped0 &&
              wrappedLast &&
              atHome &&
              escClosedOk &&
              clickRanOk &&
              tabClosedOk &&
              insideScrollStayed &&
              anchorPtrStayed &&
              outsidePtrClosed &&
              outsideScrollClosed &&
              resizeClosed &&
              blurClosed &&
              destroyOk;
            if (menuOk) observe("reach", "ph:tree-menu");
            return helperOk && headOk && menuOk;
          } finally {
            env.restore();
          }
        });
        observe("headMenu", { ok });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "headMenu")?.value;
    return differs("client-pages-head-dialog-and-tree-menu-safety", "headMenu", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "readonly-page-head-submit-caught",
      law: "client-pages-head-dialog-and-tree-menu-safety",
      history: "head-readonly-disabled-menu-near-bottom",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "headMenu" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
