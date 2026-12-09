// Oracle for client/common/quick-search.ts:
//   `client.common.quick-search`: `match()` prefix/multi-word/stable sorting, `start()` visit ranking & current-doc
//   exclusion, `quickLink()` platform kbd & menu close, and `installQuickSearch()` (KEPT localStorage visits/cache +
//   throw resilience, doc vs non-doc page reads, partial failure preservation, ⌘K/Ctrl+K & trusted frame messages,
//   keyboard/pointer nav, empty-list guards, #hash vs asUser navigation, and noopener new tab).
// Imported by dev/oracles/client/client-machines.oracle.test.ts.

import { installQuickSearch, KEPT, match, quickLink, start } from "../../../client/common/quick-search.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { checkEq, type Ev, FakeDocument, flush, makeStubGlobals, mk, NodeEl } from "./connect-quick-dom.ts";

async function runQuickSearchCheck(): Promise<string[]> {
  const bad: string[] = [];

  // 1) Pure match() and start() reference checks (including no-hint items, identity on empty query, and 5-item stable tie-breaking!)
  const items = [
    { group: "Docs", label: "My Notes", path: "/a/my-notes", hint: "/a/my-notes", id: "d1" },
    { group: "Docs", label: "Notes Beta", path: "/a/notes-b", id: "d2" },
    { group: "Docs", label: "Notes Alpha", path: "/a/notes-a", hint: "extra", id: "d3" },
    { group: "Docs", label: "Notes Gamma", path: "/a/notes-g", id: "d5" },
    { group: "Docs", label: "Notes Delta", path: "/a/notes-d", id: "d6" },
    { group: "Docs", label: "Budget", path: "/a/budget", hint: "notes finance", id: "d4" },
  ];
  checkEq(
    bad,
    "match-empty-prefix-stable-and-multiword",
    [
      match(items, "   ") === items,
      match(items, "notes").map((x) => x.id),
      match(items, "NOTES finance").map((x) => x.id),
      match(items, "undefined").map((x) => x.id),
    ],
    [true, ["d2", "d3", "d5", "d6", "d1", "d4"], ["d4"], []]
  );

  const manyOwn = Array.from({ length: 7 }, (_, i) => ({ group: "Pages", label: `P${i}`, path: `/p${i}` }));
  const manyDocs = Array.from({ length: 7 }, (_, i) => ({ group: "Documents", label: `D${i}`, path: `/d${i}`, id: `id${i}` }));
  const site = [{ group: "Erga", label: "Settings", path: "/settings" }];
  const started = start({ own: manyOwn, docs: manyDocs, site }, ["id5", "id2"], "id0");
  checkEq(
    bad,
    "start-caps-own-and-ranks-recent-excluding-here",
    [
      started.filter((x) => x.group == "Pages").map((x) => x.label),
      started.filter((x) => x.group == "Recent documents").map((x) => x.id),
      started.filter((x) => x.group == "Erga").map((x) => x.label),
    ],
    [["P0", "P1", "P2", "P3", "P4"], ["id5", "id2", "id1", "id3", "id4"], ["Settings"]]
  );

  // 2) Full DOM installQuickSearch WITH meta[name="erga-doc"]
  {
    const doc = new FakeDocument();
    doc.head.append(mk("meta", { attrs: { name: "erga-doc" }, content: "doc-cur" }));
    const prevBtn = mk("button");
    doc.body!.append(prevBtn);
    doc.activeElement = prevBtn;
    const winEl = new NodeEl("window") as NodeEl & { ergaQuickSearch?: () => void };
    const openedTabs: unknown[][] = [];
    (winEl as unknown as { open: (...a: unknown[]) => void }).open = (...args: unknown[]) => {
      openedTabs.push(args);
    };
    const loc = {
      origin: "https://erga.example.com",
      pathname: "/alice/cur",
      search: "?user=alice",
      href: "https://erga.example.com/alice/cur?user=alice",
    };
    const lsStore = new Map<string, string>();
    // 6 existing visits -> adding doc-cur caps at FEW+1 = 6
    lsStore.set(`${KEPT}?user=alice`, JSON.stringify({ visits: ["v1", "v2", "v3", "v4", "v5", "v6"] }));
    const timeouts: (() => void)[] = [];
    const calledTools: string[] = [];
    let mode: "ok" | "singlePage" | "lsFail" | "docsFail" | "pagesFail" | "allFail" = "ok";
    let gateFetch: Promise<void> | null = null;
    let releaseFetch: (() => void) | null = null;
    const armGate = () => {
      gateFetch = new Promise<void>((r) => (releaseFetch = r));
    };

    const stubs = makeStubGlobals(["document", "window", "location", "localStorage", "fetch", "addEventListener", "setTimeout"]);
    stubs.set("document", doc);
    stubs.set("window", winEl);
    stubs.set("location", loc);
    stubs.set("localStorage", {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => void lsStore.set(k, v),
    });
    stubs.set("addEventListener", (t: string, fn: (e: Ev) => void) => winEl.addEventListener(t, fn));
    stubs.set("setTimeout", (fn: () => void) => (timeouts.push(fn), timeouts.length));
    stubs.set("fetch", async (url: string) => {
      const name = String(url).split("/").pop()!.split("?")[0];
      calledTools.push(name);
      if (gateFetch) await gateFetch;
      if (
        mode == "allFail" ||
        (mode == "lsFail" && name == "ls") ||
        (mode == "docsFail" && name == "list_documents") ||
        (mode == "pagesFail" && name == "whoami")
      )
        return new Response(JSON.stringify({ error: "offline" }), { status: 503 });
      if (name == "ls") {
        const entries =
          mode == "singlePage"
            ? [{ type: "page", path: "index.html", title: "Only", address: "/alice/cur" }]
            : [
                { type: "page", path: "guide.html", title: "", address: "/alice/cur/guide" },
                { type: "page", path: "index.html", title: "Home", address: "/alice/cur" },
                { type: "page", path: "noaddr.html", title: "NoAddr" },
                { type: "file", path: "a.png", address: "/alice/cur/a.png" },
              ];
        return new Response(JSON.stringify({ result: { title: "Spec", index: "index.html", entries } }), { status: 200 });
      }
      if (name == "list_documents")
        return new Response(
          JSON.stringify({
            result: {
              documents: [
                { id: "doc-cur", title: "Current", address: "/alice/cur" },
                { id: "doc-old", title: "Older Doc", address: "/alice/old" },
              ],
            },
          }),
          { status: 200 }
        );
      return new Response(JSON.stringify({ result: { pages: [{ group: "Erga", label: "Shortcuts", path: "#shortcuts" }] } }), {
        status: 200,
      });
    });

    try {
      installQuickSearch((e) => (e as unknown as { trusted?: boolean }).trusted === true);
      const firstFn = winEl.ergaQuickSearch;
      installQuickSearch(() => false);
      checkEq(
        bad,
        "installQuickSearch-idempotent-and-caps-visits-at-6",
        [winEl.ergaQuickSearch === firstFn, JSON.parse(lsStore.get(`${KEPT}?user=alice`)!).visits],
        [true, ["doc-cur", "v1", "v2", "v3", "v4", "v5"]]
      );

      // quickLink: null no-op; link without <kbd> no crash; link with <kbd> sets platform key and opens
      quickLink(null, () => {});
      quickLink(mk("a") as unknown as HTMLElement, () => {});
      const link = mk("a", {}, [mk("kbd")]);
      let menuClosed = 0;
      quickLink(link as unknown as HTMLElement, () => menuClosed++);
      const clickEv = link.dispatch("click");
      await flush();
      const root = doc.body!.querySelector(".erga-qs")!;
      const input = root.querySelector("input")!;
      timeouts.splice(0).forEach((fn) => fn());
      const keptAfterOk = JSON.parse(lsStore.get(`${KEPT}?user=alice`)!);
      checkEq(
        bad,
        "quickLink-opens-filters-pages-and-caches-KEPT",
        [
          doc.head.querySelector("style") != null,
          root.tag,
          link.querySelector("kbd")!.textContent,
          clickEv.defaultPrevented,
          menuClosed,
          root.hidden,
          input.focused,
          calledTools.includes("whoami"),
          root.querySelectorAll(".erga-qs-item").map((i) => i.fullText()),
          keptAfterOk.of,
          keptAfterOk.docs.length,
        ],
        [
          true,
          "div",
          isMac ? "⌘K" : "Ctrl K",
          true,
          1,
          false,
          true,
          true,
          ["Home/alice/cur", "Guide/alice/cur/guide", "Older Doc/alice/old", "Shortcuts#shortcuts"],
          "doc-cur",
          2,
        ]
      );

      // ArrowDown (0->1, previous #0 aria-selected becomes "false"), ArrowUp (1->0, kills ArrowDown-only mutant!), ArrowUp (0->3 wrap),
      // keep-selection across async refresh, and Escape closes & restores focus
      root.dispatch("keydown", { key: "ArrowDown" });
      const afterDown = [
        input.getAttribute("aria-activedescendant"),
        root.querySelector("#erga-qs-0")!.getAttribute("aria-selected"),
        root.querySelector("#erga-qs-1")!.getAttribute("aria-selected"),
      ];
      root.dispatch("keydown", { key: "ArrowUp" });
      const afterUpTo0 = input.getAttribute("aria-activedescendant");
      root.dispatch("keydown", { key: "ArrowUp" });
      const afterWrapUp = input.getAttribute("aria-activedescendant");
      const lastItem = root.querySelector("#erga-qs-3")!;
      root.dispatch("keydown", { key: "Escape" });
      checkEq(
        bad,
        "keyboard-wrap-scroll-and-escape-focus",
        [afterDown, afterUpTo0, afterWrapUp, lastItem.scrolledIntoView > 0, root.hidden, prevBtn.focused],
        [["erga-qs-1", "false", "true"], "erga-qs-0", "erga-qs-3", true, true, true]
      );

      // Open with cached entries + deferred refresh: user picks #1 while refresh is in flight; refresh completes -> keeps #1 selected!
      armGate();
      winEl.ergaQuickSearch!();
      await flush();
      root.dispatch("keydown", { key: "ArrowDown" });
      const pickedBeforeRefresh = input.getAttribute("aria-activedescendant");
      releaseFetch!();
      gateFetch = null;
      await flush();
      const keptAfterRefresh = input.getAttribute("aria-activedescendant");
      root.dispatch("keydown", { key: "Escape" });

      // Refresh completing AFTER close must NOT re-render the list when hidden
      armGate();
      winEl.ergaQuickSearch!();
      await flush();
      root.dispatch("keydown", { key: "Escape" });
      root.querySelector("ul")!.innerHTML = '<li class="sentinel"></li>';
      releaseFetch!();
      gateFetch = null;
      await flush();
      const keptSentinelWhenClosed = root.querySelector(".sentinel") != null;
      checkEq(
        bad,
        "refresh-keeps-selection-and-skips-when-closed",
        [pickedBeforeRefresh, keptAfterRefresh, keptSentinelWhenClosed],
        ["erga-qs-1", "erga-qs-1", true]
      );

      // Untrusted message & modified shortcuts ignored; trusted message opens; backdrop closes
      winEl.dispatch("message", { data: { type: "erga-quick-search" } });
      winEl.dispatch("keydown", { key: "k", metaKey: isMac, ctrlKey: !isMac, shiftKey: true });
      winEl.dispatch("keydown", { key: "k", metaKey: isMac, ctrlKey: !isMac, altKey: true });
      winEl.dispatch("keydown", { key: "j", metaKey: isMac, ctrlKey: !isMac });
      const stillHidden = root.hidden;
      // lsFail, docsFail, and pagesFail each preserve prior list and do NOT overwrite KEPT
      for (const failMode of ["lsFail", "docsFail", "pagesFail"] as const) {
        lsStore.set(`${KEPT}?user=alice`, JSON.stringify({ sentinel: failMode }));
        mode = failMode;
        winEl.dispatch("message", { data: { type: "erga-quick-search" }, trusted: true } as Partial<Ev>);
        await flush();
        const itemsText = root.querySelectorAll(".erga-qs-item").map((i) => i.fullText());
        checkEq(
          bad,
          `partial-fail-${failMode}`,
          [
            itemsText.some((t) => t.startsWith("Home")),
            itemsText.some((t) => t.startsWith("Older Doc")),
            itemsText.some((t) => t.startsWith("Shortcuts")),
            JSON.parse(lsStore.get(`${KEPT}?user=alice`)!).sentinel,
          ],
          [true, true, true, failMode]
        );
        root.dispatch("keydown", { key: "Escape" });
      }
      mode = "lsFail";
      winEl.dispatch("message", { data: { type: "erga-quick-search" }, trusted: true } as Partial<Ev>);
      await flush();
      const preservedOwn = root.querySelectorAll(".erga-qs-item").some((i) => i.fullText().startsWith("Home"));
      const keptUntouchedOnLsFail = JSON.parse(lsStore.get(`${KEPT}?user=alice`)!).sentinel === "pagesFail";
      root.dispatch("pointerdown", { target: input });
      const stayedOpen = !root.hidden;
      root.dispatch("pointerdown", { target: root });
      checkEq(
        bad,
        "trust-guards-lsFail-preserve-and-backdrop",
        [stillHidden, preservedOwn, keptUntouchedOnLsFail, stayedOpen, root.hidden],
        [true, true, true, true, true]
      );

      // Single-page document omits own pages (own.length == 1 -> [])
      mode = "singlePage";
      winEl.ergaQuickSearch!();
      await flush();
      const singlePageHasOwn = root.querySelectorAll(".erga-qs-item").some((i) => i.fullText().startsWith("Only"));
      root.dispatch("keydown", { key: "Escape" });
      checkEq(bad, "single-page-omits-own-group", singlePageHasOwn, false);

      // All-fail preserves docs & site; empty search "zzz" ignores ArrowDown & Enter safely; searching "older" shows "Documents" group;
      // Enter on "#shortcuts" keeps hash without ?user=, Cmd+click on Older Doc opens noopener new tab with ?user=alice
      mode = "allFail";
      const keyOpen = winEl.dispatch("keydown", { key: "k", metaKey: isMac, ctrlKey: !isMac });
      await flush();
      input.value = "zzz";
      input.dispatch("input");
      await flush();
      const emptyText = root.querySelector(".erga-qs-empty")?.textContent;
      root.dispatch("keydown", { key: "ArrowDown" });
      root.dispatch("keydown", { key: "Enter" });
      const hrefAfterEmptyEnter = loc.href;

      input.value = "older";
      input.dispatch("input");
      await flush();
      const docsGroupHeader = root.querySelector(".erga-qs-group")?.textContent;
      const oldItem = root.querySelector(".erga-qs-item")!;
      root.dispatch("pointerdown", { target: oldItem, metaKey: true });

      // Enter with ctrlKey opens new tab; Enter with no modifier opens "#shortcuts" in current tab
      winEl.ergaQuickSearch!();
      await flush();
      input.value = "older";
      input.dispatch("input");
      await flush();
      root.dispatch("keydown", { key: "Enter", ctrlKey: true });

      winEl.ergaQuickSearch!();
      await flush();
      input.value = "shortcuts";
      input.dispatch("input");
      await flush();
      root.dispatch("keydown", { key: "Enter" });
      checkEq(
        bad,
        "empty-guards-documents-group-and-navigation",
        [keyOpen.defaultPrevented, keyOpen.stopped, emptyText, hrefAfterEmptyEnter, docsGroupHeader, openedTabs, loc.href],
        [
          true,
          true,
          "Nothing found.",
          "https://erga.example.com/alice/cur?user=alice",
          "Documents",
          [
            ["/alice/old?user=alice", "_blank", "noopener"],
            ["/alice/old?user=alice", "_blank", "noopener"],
          ],
          "#shortcuts",
        ]
      );
    } finally {
      stubs.restore();
    }
  }

  // 3) Non-document page (no meta erga-doc) + empty/stale async render/corrupt localStorage/throwing setItem:
  //    never calls `ls`, drops stale render when input changed during load, tolerates missing w.pages & storage errors
  {
    const doc = new FakeDocument();
    const winEl = new NodeEl("window") as NodeEl & { ergaQuickSearch?: () => void };
    const calls: string[] = [];
    const lsStore = new Map<string, string>();
    let releaseNonDoc!: () => void;
    const gateNonDoc = new Promise<void>((r) => (releaseNonDoc = r));
    const stubs = makeStubGlobals(["document", "window", "location", "localStorage", "fetch", "addEventListener", "setTimeout"]);
    stubs.set("document", doc);
    stubs.set("window", winEl);
    stubs.set("location", {
      origin: "https://erga.example.com",
      pathname: "/settings",
      search: "",
      href: "https://erga.example.com/settings",
    });
    stubs.set("localStorage", {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => void lsStore.set(k, v),
    });
    stubs.set("addEventListener", (t: string, fn: (e: Ev) => void) => winEl.addEventListener(t, fn));
    stubs.set("setTimeout", () => 1);
    stubs.set("fetch", async (url: string) => {
      const name = String(url).split("/").pop()!.split("?")[0];
      calls.push(name);
      await gateNonDoc;
      if (name == "list_documents")
        return new Response(
          JSON.stringify({
            result: {
              documents: [
                { id: "d1", title: "", address: "/u/d1" },
                { id: "d2", title: "Alpha", address: "/u/alpha" },
              ],
            },
          }),
          { status: 200 }
        );
      return new Response(JSON.stringify({ result: {} }), { status: 200 });
    });
    try {
      installQuickSearch();
      winEl.ergaQuickSearch!();
      const root = doc.body!.querySelector(".erga-qs")!;
      const input = root.querySelector("input")!;
      // Type "alpha" while initial render("") is awaiting load() -> render("") must bail out and leave only "Alpha"!
      input.value = "alpha";
      input.dispatch("input");
      releaseNonDoc();
      await flush();
      const nonDocItems = root.querySelectorAll(".erga-qs-item").map((i) => i.fullText());
      // Corrupt JSON + throwing storage on a fresh install does not crash
      const docErr = new FakeDocument();
      const winErr = new NodeEl("window") as NodeEl & { ergaQuickSearch?: () => void };
      docErr.head.append(mk("meta", { attrs: { name: "erga-doc" }, content: "d-err" }));
      stubs.set("document", docErr);
      stubs.set("window", winErr);
      stubs.set("localStorage", {
        getItem: () => "{bad-json",
        setItem: () => {
          throw new Error("quota");
        },
      });
      installQuickSearch();
      checkEq(
        bad,
        "non-doc-page-skips-ls-stale-render-and-storage-errors",
        [calls.includes("ls"), lsStore.has(KEPT), nonDocItems, typeof winErr.ergaQuickSearch],
        [false, true, ["Alpha/u/alpha"], "function"]
      );
    } finally {
      stubs.restore();
    }
  }
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "client.common.quick-search",
  owns: ["client/common/quick-search.ts"],
  law: {
    id: "client.common.quick-search.law",
    statement:
      "match() prioritizes label prefixes stably across multi-word queries, start() excludes the current doc and ranks visits, quickLink wires the platform key, and installQuickSearch handles ⌘K/Ctrl+K, trusted frame messages, KEPT caching, partial-failure preservation, keyboard/pointer nav, and #hash vs asUser navigation.",
    authority: "client/common/quick-search.ts",
  },
  histories: { fixed: [{ name: "quick-search-end-to-end", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runQuickSearchCheck()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("client.common.quick-search.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-untrusted-frame-opening-quick-search",
      law: "client.common.quick-search.law",
      difference: /trust-guards-lsFail-preserve-and-backdrop/,
      history: "quick-search-end-to-end",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["trust-guards-lsFail-preserve-and-backdrop: got [false]"] } : o)),
    },
  ],
  determinism: true,
});
