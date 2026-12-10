// Erga Oracles for Client Shell Naming, People, Chrome & Editor:
//   - client/shell/naming.ts
//   - client/shell/people.ts
//   - client/shell/chrome.ts
//   - client/shell/editor.ts
// Imported by dev/oracles/client/client-editor-socket.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import type { DocName } from "../../../contracts/http/document.ts";
import type { Shell } from "../../../client/shell/shell.ts";
import type { ShellPresence } from "../../../client/shell/shell-room.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { type El, el, flush, makeStubGlobals, mountEnv } from "./admin-dom-harness.ts";
import { withShellUiLock } from "./shell-ui-and-alerts.ts";

type NpcMods = {
  shell: typeof import("../../../client/shell/shell.ts");
  naming: typeof import("../../../client/shell/naming.ts");
  people: typeof import("../../../client/shell/people.ts");
  chrome: typeof import("../../../client/shell/chrome.ts");
  editor: typeof import("../../../client/shell/editor.ts");
};
let cachedNpcMods: NpcMods | null = null;
async function getNpcMods(): Promise<NpcMods> {
  if (cachedNpcMods) return cachedNpcMods;
  const [shell, naming, people, chrome, editor] = await Promise.all([
    import("../../../client/shell/shell.ts"),
    import("../../../client/shell/naming.ts"),
    import("../../../client/shell/people.ts"),
    import("../../../client/shell/chrome.ts"),
    import("../../../client/shell/editor.ts"),
    import("../../../client/pages/pages-tree.ts"),
    import("../../../client/pages/settings.ts"),
  ]);
  cachedNpcMods = { shell, naming, people, chrome, editor };
  return cachedNpcMods;
}

const NpcCaseSchema = Schema.Struct({
  phone: Schema.Boolean,
  hasAccount: Schema.Boolean,
  slugFails: Schema.Boolean,
  hasSettings: Schema.Boolean,
  homepage: Schema.Boolean,
});
type NpcHistory = typeof NpcCaseSchema.Type;

function buildNpcDom(doc: ReturnType<typeof mountEnv>["doc"], body: El, head: El, hasAccount: boolean, homepage: boolean) {
  const mTitle = doc.createElement("meta");
  mTitle.setAttribute("name", "erga-title");
  mTitle.setAttribute("content", "");
  const mAddr = doc.createElement("meta");
  mAddr.setAttribute("name", "erga-address");
  mAddr.setAttribute("content", "");
  head.append(mTitle, mAddr);
  if (hasAccount) {
    const mAcc = doc.createElement("meta");
    mAcc.setAttribute("name", "erga-account");
    mAcc.setAttribute(
      "content",
      JSON.stringify({
        docs: "/documents",
        settings: "/settings",
        admin: homepage ? undefined : "/admin",
        feedback: "/feedback",
        signOut: "/logout",
      })
    );
    head.append(mAcc);
  }

  const titleText = el("span", { id: "doc-title-text" });
  const titleBtn = el("button", { id: "doc-title", hidden: true }, [titleText]);
  const btnEdit = el("a", { id: "btn-edit" });
  const navBack = el("a", { id: "nav-back", className: "nav-back" });
  const navDocs = el("div", { id: "nav-documents" }, [navBack, titleBtn]);
  const peopleEl = el("div", { id: "people" });
  const meSlot = el("div", { id: "me" });
  const btnSettings = el("button", { id: "btn-settings", data: { tip: "Settings ⌘," } });
  const tipBtn = el("button", { data: { tip: "Redo ⌘⇧Z" } });
  const chromeTop = el("div", { className: "chrome-top" }, [btnEdit, btnSettings, tipBtn]);

  const namingPrefix = el("span", { id: "naming-prefix" });
  const namingTitle = el("input", { id: "naming-title" });
  const namingSlug = el("input", { id: "naming-slug" });
  const namingStatus = el("p", { id: "naming-status" });
  const namingCancel = el("button", { id: "naming-cancel", type: "button" });
  const namingForm = el("form", { id: "naming-form" }, [namingPrefix, namingTitle, namingSlug, namingStatus, namingCancel]);
  const namingCard = el("div", { id: "naming", hidden: true }, [namingForm]);

  const pagesTree = el("div", { id: "pages-tree" });
  const pagesCard = el("div", { id: "pages", hidden: true }, [pagesTree]);
  const sharingCard = el("div", { id: "sharing", hidden: true });

  const accountCard = el("div", { id: "account", hidden: true }, [
    el("div", { id: "account-name" }),
    el("div", { id: "account-login" }),
    el("button", { id: "account-go" }),
    el("a", { id: "account-documents" }),
    el("a", { id: "account-settings" }),
    el("a", { id: "account-admin" }),
    el("a", { id: "account-feedback" }),
    el("a", { id: "account-out" }),
  ]);

  body.append(navDocs, peopleEl, meSlot, chromeTop, namingCard, pagesCard, sharingCard, accountCard);
  return {
    mTitle,
    mAddr,
    titleBtn,
    titleText,
    btnEdit,
    peopleEl,
    meSlot,
    btnSettings,
    tipBtn,
    namingPrefix,
    namingTitle,
    namingSlug,
    namingStatus,
    namingCancel,
    namingForm,
    namingCard,
    pagesTree,
    pagesCard,
    sharingCard,
    accountCard,
  };
}

defineOracle({
  id: "client.shell.naming-people-and-chrome",
  owns: ["client/shell/naming.ts", "client/shell/people.ts", "client/shell/chrome.ts", "client/shell/editor.ts"],
  law: {
    id: "client-shell-naming-people-and-chrome-safety",
    statement:
      "mountEditor steps editor-state and calls shell.page.say iff effects.say is true; mountNaming shows title/address/href/history, hides slug on /_home, persists offline pending title renames until sendTitle succeeds and stops persisting after signedOut(), restores typed form state with error on rename_document refusal, and mounts/toggles/closes pages-tree with Escape and ?pages/sessionStorage reopen; mountPeople deduplicates presence, enforces safeAvatar() + no-referrer + img error fallback, renders away person for solo active agent, caps visible avatars at 2 (phone) vs 4 (desktop) with +N and data-w width, spreads on touch tap and stacks on outside press, and gates account menu links on meta[name=erga-account]; mountChrome suppresses hideChrome while any card is open, enforces typing grace and 30px/400ms pointer wake threshold, closes peer cards via cardOpened(), and raises a settings alert if loadSettings fails.",
    authority: "client/shell/naming.ts, client/shell/people.ts, client/shell/chrome.ts, client/shell/editor.ts",
  },
  arbitrary: Arbitrary.schema(NpcCaseSchema),
  histories: {
    fixedSeeds: [5101, 5102],
    runs: 8,
    fixed: [
      {
        name: "npc-desktop-account-ok-settings",
        enters: ["npc:editor", "npc:naming", "npc:people", "npc:chrome"],
        history: { phone: false, hasAccount: true, slugFails: false, hasSettings: true, homepage: false },
      },
      {
        name: "npc-phone-no-account-slug-fail-home",
        enters: ["npc:editor", "npc:naming", "npc:people", "npc:chrome"],
        history: { phone: true, hasAccount: false, slugFails: true, hasSettings: false, homepage: true },
      },
    ],
  },
  states: ["npc:editor", "npc:naming", "npc:people", "npc:chrome"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: NpcHistory, observe) => {
        const failed = await withShellUiLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };
          let phoneMatches = h.phone;
          const phoneListeners: Array<() => void> = [];
          const toolCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
          const env = mountEnv({
            pathname: "/ada/doc",
            search: h.homepage ? "?pages" : "",
            matchMedia: (q) => ({
              get matches() {
                return q.includes("759.98") ? phoneMatches : false;
              },
              addEventListener: (_t: string, fn: () => void) => phoneListeners.push(fn),
              removeEventListener: () => {},
            }),
            fetch: async (url, init) => {
              const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
              const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              toolCalls.push({ name, body });
              if (name == "rename_document") {
                if (h.slugFails) return Response.json({ ok: false, error: "Slug already taken" }, { status: 409 });
                return Response.json({
                  ok: true,
                  result: {
                    id: "doc-1",
                    owner: "ada",
                    title: "Renamed Title",
                    slug: String(body.slug ?? "new-slug"),
                    address: `/ada/${String(body.slug ?? "new-slug")}`,
                    titleSet: true,
                    slugSet: true,
                  } satisfies DocName,
                });
              }
              if (name == "ls") {
                return Response.json({
                  ok: true,
                  result: {
                    entries: [
                      { path: "index.html", type: "page", title: "Home", relative: true },
                      { path: "about.html", type: "page", title: "About", relative: false },
                    ],
                    canEdit: true,
                  },
                });
              }
              return Response.json({ ok: true, result: {} });
            },
          });
          const extraStubs = makeStubGlobals(["ergaWithEdit"]);
          extraStubs.set("ergaWithEdit", (at: string, edit: boolean) => (edit ? `${at}?edit` : at));

          try {
            const mods = await getNpcMods();
            const dom = buildNpcDom(env.doc, env.body, env.head, h.hasAccount, h.homepage);
            env.body.classList.add("erga-editing");

            const frameMsgs: unknown[] = [];
            env.win.ergaFrames = { send: (m: unknown) => frameMsgs.push(m) };

            let sayCount = 0;
            let connected = false;
            const sentTitles: string[] = [];
            let sendTitleResult = true;
            const openedCards: string[] = [];
            const closedSharing: boolean[] = [];
            const goTos: Array<{ url: string; replace?: boolean }> = [];
            const swapped: string[] = [];
            let unsavedEdits = 0;
            const raisedAlerts: Array<{ key: string; title: string }> = [];
            const endedAlerts: string[] = [];
            let presenceList: ShellPresence[] = [];
            const caretPaths = new Map<number, string>();

            const initDocName: DocName = h.homepage
              ? { id: "doc-1", owner: "ada", title: "Home Page", slug: "home", address: "/_home", titleSet: false, slugSet: false }
              : { id: "doc-1", owner: "ada", title: "My Doc", slug: "doc", address: "/ada/doc", titleSet: false, slugSet: false };

            const fakeShell = {
              docId: "doc-1",
              as: "",
              pagePath: "index.html",
              me: { user: "ada", name: "Ada Lovelace", color: "#2f6fec", kind: "person" as const },
              info: { docName: initDocName, userId: "ada", user: "Ada Lovelace", path: "index.html", maxFileMb: 10 },
              docName: null as DocName | null,
              docSettings: null as Shell["docSettings"],
              treeEntries: [
                { path: "index.html", type: "page" as const, title: "Home", relative: true },
                { path: "about.html", type: "page" as const, title: "About", relative: false },
              ],
              socket: {
                get connected() {
                  return connected;
                },
                sendTitle: async (t: string) => {
                  sentTitles.push(t);
                  return sendTitleResult;
                },
                shown: (meUser: string) => presenceList.filter((p) => p.user.user != meUser || p.user.kind == "agent"),
                hasCaret: (p: ShellPresence, path: string) => caretPaths.get(p.client) == path,
              },
              page: {
                say: () => {
                  sayCount++;
                },
              },
              unsaved: {
                edit: () => {
                  unsavedEdits++;
                },
              },
              sharing: {
                toggleSharing: (force?: boolean) => {
                  if (force === false) dom.sharingCard.hidden = true;
                  closedSharing.push(Boolean(force));
                },
              },
              uploads: {
                pending: () => ({}),
                addIn: () => [],
              },
              alerts: {
                raise: (a: { key: string; title: string }) => raisedAlerts.push(a),
                end: (key: string) => endedAlerts.push(key),
              },
              goTo: (url: string, replace?: boolean) => goTos.push({ url, replace }),
              swapPage: (p: string) => {
                swapped.push(p);
                return true;
              },
              chrome: {
                cardOpened: (c: string) => openedCards.push(c),
              },
            } as unknown as Shell;

            // ============================================================ 1. editor.ts
            const editor = mods.editor.mountEditor(fakeShell, true, false);
            fakeShell.editor = editor;
            const edInitOk = editor.state.editing === true && editor.state.full === false && sayCount == 0;
            editor.send({ type: "sync" });
            const sayAfterSync = sayCount;
            editor.send({ type: "full", on: true });
            const sayAfterFull = sayCount;
            editor.send({ type: "full", on: true }); // no-op -> sayCount unchanged
            const sayAfterSameFull = sayCount;
            editor.send({ type: "full", on: false });
            editor.send({ type: "editing", on: false });
            const sayAfterStop = sayCount;
            editor.send({ type: "editing", on: true });
            const editorOk =
              check("edInitOk", edInitOk) &&
              check("edSyncSay", sayAfterSync > 0) &&
              check("edFullSay", sayAfterFull > sayAfterSync && sayAfterSameFull == sayAfterFull) &&
              check("edStopSay", sayAfterStop > sayAfterFull && editor.state.editing === true);
            if (editorOk) observe("reach", "npc:editor");

            // ============================================================ 2. naming.ts
            // Pre-seed sessionStorage erga:pages-open for non-homepage case to verify sessionStorage reopen too!
            if (!h.homepage) sessionStorage.setItem("erga:pages-open", mods.shell.BASE);
            const naming = mods.naming.mountNaming(fakeShell);
            fakeShell.naming = naming;
            const initNameOk =
              dom.titleText.textContent == initDocName.title &&
              !dom.titleBtn.hidden &&
              dom.titleBtn.getAttribute("aria-label") == `${initDocName.title}: its pages` &&
              dom.mTitle.getAttribute("content") == initDocName.title &&
              dom.mAddr.getAttribute("content") == initDocName.address &&
              dom.btnEdit.getAttribute("href") == (h.homepage ? "/_home" : "/ada/doc") &&
              frameMsgs.length >= 1;

            // Open naming card -> check prefix, slug hidden on homepage, hint text, slug auto-follow vs manual touch!
            naming.toggleNaming(true);
            const namingOpenOk =
              !dom.namingCard.hidden &&
              dom.titleBtn.getAttribute("aria-expanded") == "true" &&
              openedCards.includes("naming") &&
              dom.namingSlug.hidden === h.homepage &&
              dom.namingPrefix.textContent == (h.homepage ? "/_home" : "/ada/") &&
              dom.namingStatus.textContent.includes("first heading");

            // Empty title -> heading hint; non-empty title -> slug follows via slugify until slugIn edited!
            dom.namingTitle.value = "";
            dom.namingTitle.dispatch("input");
            const emptyHintOk = dom.namingStatus.textContent.includes("Empty, the title follows");
            dom.namingTitle.value = "New Cool Title";
            dom.namingTitle.dispatch("input");
            const slugAutoFollowed = h.homepage ? true : dom.namingSlug.value == "new-cool-title";
            dom.namingSlug.value = "";
            dom.namingSlug.dispatch("input");
            const emptySlugHintOk = dom.namingStatus.textContent.includes("Empty, the address follows");
            dom.namingSlug.value = "custom-slug";
            dom.namingSlug.dispatch("input");
            dom.namingTitle.value = "Renamed Title";
            dom.namingTitle.dispatch("input");
            const slugStayedManual = dom.namingSlug.value == "custom-slug";

            // Cancel button closes; outside pointerdown closes
            dom.namingCancel.click();
            const cancelClosed = dom.namingCard.hidden === true;
            naming.toggleNaming(true);
            env.body.bubble("pointerdown");
            const outsideClosed = dom.namingCard.hidden === true;

            // Submit changed title (offline -> pending kept in localStorage; flushTitle returns false while disconnected, true once connected!)
            naming.toggleNaming(true);
            dom.namingTitle.value = "Renamed Title";
            dom.namingSlug.value = "custom-slug";
            dom.namingSlug.dispatch("input");
            dom.namingForm.dispatch("submit");
            await flush(30);
            const titleKey = `erga:title:${mods.shell.BASE}`;
            const pendingSavedOffline =
              naming.hasPending() === true &&
              unsavedEdits >= 1 &&
              (env.localStore.get(titleKey)?.includes("Renamed Title") ?? false) &&
              (await naming.flushTitle()) === false;
            const slugSubmitOk = h.slugFails
              ? !dom.namingCard.hidden &&
                dom.namingStatus.classList.contains("error") &&
                dom.namingStatus.textContent == "Slug already taken" &&
                dom.namingSlug.value == "custom-slug"
              : dom.namingCard.hidden && fakeShell.docName?.slug == "custom-slug";
            if (!dom.namingCard.hidden) naming.toggleNaming(false);

            // Reconnect socket -> flushTitle sends title & clears localStorage!
            connected = true;
            const flushedOk =
              (await naming.flushTitle()) === true &&
              sentTitles.includes("Renamed Title") &&
              naming.hasPending() === false &&
              !env.localStore.has(titleKey);

            // After signedOut(), submitting a title NEVER writes to localStorage!
            naming.signedOut();
            connected = false;
            naming.toggleNaming(true);
            dom.namingTitle.value = "After Signout";
            dom.namingForm.dispatch("submit");
            await flush(20);
            const noWriteAfterSignout = !env.localStore.has(titleKey);

            // Pages card: rAF opens from ?pages or sessionStorage erga:pages-open, loads pages-tree, Escape closes & focuses titleBtn!
            env.flushRaf();
            await flush(40);
            const pagesOpenedOk = !dom.pagesCard.hidden && naming.tree() != null;
            dom.pagesCard.dispatch("keydown", { key: "Escape" });
            const pagesEscClosed = dom.pagesCard.hidden === true && dom.titleBtn.focused === true;
            // Reopen via titleBtn click (second open uses cached tree), close via outside pointerdown
            dom.titleBtn.click();
            const titleBtnOpenedPages = !dom.pagesCard.hidden;
            env.body.bubble("pointerdown");
            const pagesOutsideClosed = dom.pagesCard.hidden === true;

            const namingOk =
              check("initNameOk", initNameOk) &&
              check("namingOpenOk", namingOpenOk) &&
              check("emptyHintOk", emptyHintOk) &&
              check("slugAutoFollowed", slugAutoFollowed) &&
              check("emptySlugHintOk", emptySlugHintOk) &&
              check("slugStayedManual", slugStayedManual) &&
              check("cancelClosed", cancelClosed) &&
              check("outsideClosed", outsideClosed) &&
              check("pendingSavedOffline", pendingSavedOffline) &&
              check("slugSubmitOk", slugSubmitOk) &&
              check("flushedOk", flushedOk) &&
              check("noWriteAfterSignout", noWriteAfterSignout) &&
              check("pagesOpenedOk", pagesOpenedOk) &&
              check("pagesEscClosed", pagesEscClosed) &&
              check("titleBtnOpenedPages", titleBtnOpenedPages) &&
              check("pagesOutsideClosed", pagesOutsideClosed);
            if (namingOk) observe("reach", "npc:naming");

            // ============================================================ 3. people.ts
            const people = mods.people.mountPeople(fakeShell);
            fakeShell.people = people;
            presenceList = [
              {
                client: 1,
                user: {
                  user: "bob",
                  name: "Bob",
                  color: "#e11",
                  kind: "person",
                  avatar: "https://avatars.githubusercontent.com/u/1?v=4",
                },
              },
              {
                client: 2,
                user: { user: "eve", name: "Eve", color: "#0a0", kind: "person", avatar: "https://evil.example.com/steal.png" },
              },
              { client: 3, user: { user: "carol", name: "Carol", color: "#08f", kind: "person" } },
              { client: 4, user: { user: "dan", name: "Dan", color: "#f80", kind: "person" } },
              {
                client: 5,
                user: { user: "frank", name: "Frank’s agent", color: "#80f", kind: "agent" },
                busy: true,
                activity: "editing",
              },
              // Idle agent with no cursorPath is ignored!
              { client: 6, user: { user: "ghost", name: "Ghost's agent", color: "#999", kind: "agent" }, busy: false },
              // Busy agent for Bob attaches badge to Bob
              {
                client: 7,
                user: { user: "bob", name: "Bob's agent", color: "#e11", kind: "agent" },
                busy: false,
                cursorPath: "index.html",
              },
            ];
            caretPaths.set(1, "index.html"); // Bob has caret; Eve/Carol/Dan don't
            people.presenceChanged();
            const expectedShown = h.phone ? 2 : 4;
            const totalOthers = 5; // bob, eve, carol, dan, frank(away)
            const expectedExtra = totalOthers - expectedShown;
            const bobAvatar = dom.peopleEl.querySelectorAll(".avatar").find((a) => a.dataset.name == "Bob")!;
            const eveAvatar = dom.peopleEl.querySelectorAll(".avatar").find((a) => a.dataset.name == "Eve")!;
            const frankAvatar = dom.peopleEl.querySelectorAll(".avatar").find((a) => a.dataset.name == "Frank")!;
            const bobImg = bobAvatar.querySelector("img");
            const safeAvatarOk =
              bobImg != null &&
              bobImg.draggable === false &&
              bobImg.referrerPolicy == "no-referrer" &&
              bobAvatar.dataset.tip == "Bob" &&
              eveAvatar.querySelector("img") == null &&
              // Image load error removes broken img so initials show through!
              (bobImg.dispatch("error"), bobAvatar.querySelector("img") == null);
            const frankBadge = dom.peopleEl.querySelector(".agent-badge.busy");
            const bobBadge = dom.peopleEl.querySelectorAll(".agent-badge").find((b) => !b.classList.contains("busy"));
            const awayAndBadgeOk =
              frankAvatar != null &&
              frankAvatar.classList.contains("away") &&
              frankAvatar.getAttribute("aria-disabled") == "true" &&
              frankAvatar.dataset.tip == "Frank (not here)" &&
              frankBadge?.getAttribute("aria-label") == "Frank’s agent: editing (hasn't edited yet)" &&
              frankBadge?.style["--c"] == "#80f" &&
              bobBadge?.getAttribute("aria-label") == "Bob's agent: idle (hasn't edited yet)" &&
              dom.peopleEl.querySelectorAll(".agent-badge.busy").length == 1 &&
              dom.peopleEl.querySelectorAll(".agent-badge").length == 2 &&
              !dom.peopleEl.querySelectorAll(".avatar").some((a) => a.dataset.name == "Ghost") &&
              bobAvatar.getAttribute("aria-disabled") == null &&
              eveAvatar.getAttribute("aria-disabled") == "true" &&
              (eveAvatar.dataset.tip?.includes("not in the text yet") ?? false);
            const moreEl = dom.peopleEl.querySelector(".more");
            const stackMathOk =
              moreEl?.tag == "span" &&
              moreEl.textContent == `+${expectedExtra}` &&
              moreEl.getAttribute("aria-hidden") == "true" &&
              dom.peopleEl.querySelectorAll(".person.extra").length == expectedExtra &&
              Number(dom.peopleEl.dataset.w) == 26 + (expectedShown + 1 - 1) * (26 - 9);

            // Media query flip re-renders SHOWN (phone <-> desktop)
            phoneMatches = !phoneMatches;
            for (const fn of phoneListeners) fn();
            const flippedShown = phoneMatches ? 2 : 4;
            const mediaFlipOk = dom.peopleEl.querySelector(".more")?.textContent == `+${totalOthers - flippedShown}`;

            // Mouse pointerdown does NOT spread; touch tap spreads stack & stops propagation; outside pointerdown stacks again!
            const currentAvatar = dom.peopleEl.querySelector(".avatar")!;
            let avatarClickReached = false;
            currentAvatar.addEventListener("click", () => {
              avatarClickReached = true;
            });
            dom.peopleEl.dispatch("pointerdown", { pointerType: "mouse" });
            const mouseNoSpread = !dom.peopleEl.classList.contains("spread");
            dom.peopleEl.dispatch("pointerdown", { pointerType: "touch" });
            currentAvatar.click();
            const touchSpreadOk = mouseNoSpread && dom.peopleEl.classList.contains("spread") && !avatarClickReached;
            env.body.bubble("pointerdown");
            const outsideStackedOk = !dom.peopleEl.classList.contains("spread");

            // Account button + menu
            const meBtn = people.accountBtn!;
            meBtn.click();
            const accountOk = h.hasAccount
              ? !dom.accountCard.hidden &&
                env.doc.getElementById("account-name")!.textContent == "Ada Lovelace" &&
                env.doc.getElementById("account-login")!.textContent == "ada" &&
                env.doc.getElementById("account-documents")!.hidden === false &&
                env.doc.getElementById("account-admin")!.hidden === h.homepage
              : dom.accountCard.hidden && meBtn.getAttribute("aria-disabled") == "true";
            people.toggleAccount(false);

            const peopleOk =
              check("safeAvatarOk", safeAvatarOk) &&
              check("awayAndBadgeOk", awayAndBadgeOk) &&
              check("stackMathOk", stackMathOk) &&
              check("mediaFlipOk", mediaFlipOk) &&
              check("touchSpreadOk", touchSpreadOk) &&
              check("outsideStackedOk", outsideStackedOk) &&
              check("accountOk", accountOk);
            if (peopleOk) observe("reach", "npc:people");

            // ============================================================ 4. chrome.ts
            let settingsToggled = 0;
            let settingsOpen = false;
            env.win.ergaSettings = h.hasSettings
              ? {
                  mount: (opts: { onToggle?: (open: boolean) => void }) => ({
                    isOpen: () => settingsOpen,
                    toggle: (force?: boolean) => {
                      settingsToggled++;
                      settingsOpen = typeof force == "boolean" ? force : !settingsOpen;
                      opts.onToggle?.(settingsOpen);
                    },
                    escape: () => false,
                  }),
                }
              : undefined;
            const chrome = mods.chrome.mountChrome(fakeShell);
            fakeShell.chrome = chrome;

            // Hide suppressed while a card (#sharing) is open!
            dom.sharingCard.hidden = false;
            chrome.hideChrome();
            const suppressedByCard = !env.body.classList.contains("chrome-hidden");
            dom.sharingCard.hidden = true;
            chrome.hideChrome();
            const hiddenWhenClear = env.body.classList.contains("chrome-hidden");

            // Pointer movement within TYPING_GRACE_MS (600ms) after keyPressed does NOT wake chrome!
            env.setPerfNow(2000);
            chrome.keyPressed();
            env.setPerfNow(2300);
            chrome.pointerMoved({ clientX: 0, clientY: 0 } as MouseEvent);
            chrome.pointerMoved({ clientX: 100, clientY: 0 } as MouseEvent);
            const graceHeld = env.body.classList.contains("chrome-hidden");

            // Exact boundaries: typing grace (<600ms stays hidden, ==600ms allowed), WAKE_MS (<=400ms), WAKE_PX (==30px stays hidden, 31px wakes)!
            env.setPerfNow(2599);
            chrome.pointerMoved({ clientX: 0, clientY: 0 } as MouseEvent);
            chrome.pointerMoved({ clientX: 100, clientY: 0 } as MouseEvent);
            const graceHeldAt599 = env.body.classList.contains("chrome-hidden");
            env.setPerfNow(2600);
            chrome.pointerMoved({ clientX: 100, clientY: 100 } as MouseEvent);
            env.setPerfNow(3000); // exactly 400ms after anchor
            chrome.pointerMoved({ clientX: 70, clientY: 100 } as MouseEvent); // exactly 30px (negative dx -> kills + vs -!)
            const smallMoveStayedHidden = graceHeldAt599 && env.body.classList.contains("chrome-hidden");
            env.setPerfNow(3001); // > 400ms resets anchor
            chrome.pointerMoved({ clientX: 100, clientY: 100 } as MouseEvent);
            env.setPerfNow(3100);
            chrome.pointerMoved({ clientX: 69, clientY: 100 } as MouseEvent); // 31px > 30px!
            const wokeOnMove = !env.body.classList.contains("chrome-hidden");
            chrome.showChrome(); // idempotent when already shown

            // cardOpened shows chrome & closes other cards
            chrome.hideChrome();
            dom.sharingCard.hidden = false;
            chrome.cardOpened("naming");
            const cardOpenedOk = !env.body.classList.contains("chrome-hidden") && Boolean(dom.sharingCard.hidden);

            // Settings button click -> mounts ergaSettings & toggles, or raises settings alert with exact title/detail if unavailable!
            dom.btnSettings.click();
            await flush(30);
            const settingsClickOk = h.hasSettings
              ? settingsToggled >= 1 && endedAlerts.includes("settings") && fakeShell.docSettings != null
              : raisedAlerts.some((a) => a.key == "settings" && a.title == "Couldn't load the document's settings");

            const chromeOk =
              check("suppressedByCard", suppressedByCard) &&
              check("hiddenWhenClear", hiddenWhenClear) &&
              check("graceHeld", graceHeld) &&
              check("smallMoveStayedHidden", smallMoveStayedHidden) &&
              check("wokeOnMove", wokeOnMove) &&
              check("cardOpenedOk", cardOpenedOk) &&
              check("settingsClickOk", settingsClickOk);
            if (chromeOk) observe("reach", "npc:chrome");

            return bad;
          } finally {
            env.restore();
            extraStubs.restore();
          }
        });
        observe("npc", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "npc")?.value;
    return differs("client-shell-naming-people-and-chrome-safety", "npc", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "evil-avatar-url-accepted-caught",
      law: "client-shell-naming-people-and-chrome-safety",
      history: "npc-desktop-account-ok-settings",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "npc" ? { ...o, value: { failed: ["safeAvatarOk"] } } : o)),
    },
  ],
});
