// Erga Oracles for Client Pages (100% of client/pages/):
//   - client/pages/versions.ts
//   - client/pages/settings-publishing.ts
//   - client/pages/settings.ts (imported from ./pages-settings.ts)
//   - client/pages/settings.ts & versions.ts bounded versions window (imported from ./pages-versions.ts)
//   - client/pages/page-head.ts, pages-tree-style.ts, pages-tree-menu.ts (imported from ./pages-head-and-menu.ts)
//   - client/pages/pages-tree.ts (imported from ./pages-tree.ts)

import { Arbitrary, Schema } from "effect";
import { type Publishing, PUBLISHING_HTML, publishingSection } from "../../../client/pages/settings-publishing.ts";
import { clock, RECENT } from "../../../client/pages/versions.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW, flush, mountEnv } from "./admin-dom-harness.ts";
import "./pages-head-and-menu.ts";
import { jsonRes, makePub, withPagesLock } from "./pages-settings.ts";
import "./pages-tree.ts";
import "./pages-versions.ts";

// ================================================================ 1. client/pages/versions.ts & client/pages/settings-publishing.ts

const PubCaseSchema = Schema.Struct({
  canPublish: Schema.Boolean,
  startServing: Schema.Boolean,
  failTools: Schema.Boolean,
  stateMode: Schema.Literals(["idle", "live", "publishing", "failed"]),
});
type PubHistory = typeof PubCaseSchema.Type;

defineOracle({
  id: "client.pages.versions-and-publishing",
  owns: ["client/pages/versions.ts", "client/pages/settings-publishing.ts"],
  law: {
    id: "client-pages-versions-and-publishing-safety",
    statement:
      "versions.ts exports RECENT=10 and formats same-day vs cross-day timestamps via clock(); publishingSection enforces admin-only canPublish disabling with hover tips, restricts the Erga header bar to erga domains, guards leaving a serving domain and replacing another document's domain with explicit inline confirmations (chained when both apply), supports keyboard listbox navigation and Escape dismissal, ignores stale set() updates while pubBusy, and triggers publish_document with newer-version styling.",
    authority: "client/pages/versions.ts, client/pages/settings-publishing.ts",
  },
  arbitrary: Arbitrary.schema(PubCaseSchema),
  histories: {
    fixedSeeds: [4701, 4702],
    runs: 8,
    fixed: [
      {
        name: "pub-admin-serving-chained-confirm-live",
        enters: ["pub:clock", "pub:render-states", "pub:confirm-and-publish"],
        history: { canPublish: true, startServing: true, failTools: false, stateMode: "live" },
      },
      {
        name: "pub-admin-free-domain-fail-tools",
        enters: ["pub:clock", "pub:render-states", "pub:confirm-and-publish"],
        history: { canPublish: true, startServing: false, failTools: true, stateMode: "failed" },
      },
      {
        name: "pub-non-admin-readonly-publishing",
        enters: ["pub:clock", "pub:render-states", "pub:non-admin"],
        history: { canPublish: false, startServing: false, failTools: false, stateMode: "publishing" },
      },
      {
        name: "pub-admin-idle-not-published",
        enters: ["pub:clock", "pub:render-states", "pub:confirm-and-publish"],
        history: { canPublish: true, startServing: false, failTools: false, stateMode: "idle" },
      },
    ],
  },
  states: ["pub:clock", "pub:render-states", "pub:confirm-and-publish", "pub:non-admin"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: PubHistory, observe) => {
        const ok = await withPagesLock(async () => {
          // 1. versions.ts: RECENT & clock()
          const sameDayIso = new Date(BASE_NOW - 30 * 60_000).toISOString();
          const prevDayIso = new Date(BASE_NOW - 48 * 3600_000).toISOString();
          const sameClock = clock(sameDayIso, BASE_NOW);
          const prevClock = clock(prevDayIso, BASE_NOW);
          const clockOk = RECENT == 10 && !sameClock.includes(",") && prevClock.includes(",");
          if (clockOk) observe("reach", "pub:clock");

          // 2. publishingSection in virtual DOM
          const toolCalls: Array<{ name: string; body: Record<string, unknown> }> = [];
          let holdPublish: (() => void) | null = null;
          let failNow = h.failTools;
          let currentPub: Publishing = makePub({
            canPublish: h.canPublish,
            domain: h.startServing ? "erga.example.com" : h.stateMode == "idle" ? null : "docs.example.com",
            serving: h.startServing,
            bars: h.startServing,
            state: h.stateMode == "live" ? "published" : h.stateMode == "idle" ? "free" : h.stateMode,
            at: h.stateMode == "live" || h.stateMode == "failed" ? sameDayIso : null,
            version: h.stateMode == "live" ? 3 : null,
            error: h.stateMode == "failed" ? (h.failTools ? "DNS failed" : "") : null,
            domains: [
              {
                domain: "erga.example.com",
                erga: true,
                document: h.startServing ? { id: "doc-1", title: "My Doc", address: "/ada/my-doc" } : null,
              },
              { domain: "blog.example.com", erga: false, document: { id: "doc-other", title: "Other <Blog>", address: "/ada/blog" } },
              { domain: "docs.example.com", erga: false, document: null },
            ],
          });
          const env = mountEnv({
            fetch: async (url, init) => {
              const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
              const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              toolCalls.push({ name, body });
              if (name == "publish_document" && holdPublish) {
                await new Promise<void>((r) => {
                  const done = holdPublish!;
                  holdPublish = () => {
                    done();
                    r();
                  };
                });
              }
              if (failNow) return jsonRes({ ok: false, error: `Denied ${name}` }, 403);
              if (name == "set_publishing") {
                const nextDom = body.domain === undefined ? currentPub.domain : (body.domain as string) || null;
                currentPub = {
                  ...currentPub,
                  domain: nextDom,
                  serving: false,
                  bars: body.bars !== undefined ? Boolean(body.bars) : currentPub.bars,
                };
                return jsonRes({ ok: true, result: { publishing: currentPub } });
              }
              if (name == "publish_document") {
                currentPub = { ...currentPub, state: "published", serving: true, version: 5, at: sameDayIso, error: null };
                return jsonRes({ ok: true, result: { publishing: currentPub } });
              }
              return jsonRes({ ok: true, result: {} });
            },
          });
          try {
            const pop = env.doc.createElement("div");
            pop.innerHTML = PUBLISHING_HTML;
            env.body.append(pop);
            const tip = (el: Element, text: string) => {
              if (text) {
                el.setAttribute("data-tip", text);
                el.setAttribute("aria-description", text);
              } else {
                el.removeAttribute("data-tip");
                el.removeAttribute("aria-description");
              }
            };
            let changedCount = 0;
            let reloadCount = 0;
            const sec = publishingSection({
              pop: pop as unknown as HTMLElement,
              docId: "doc-1",
              tip,
              current: () => 5,
              changed: () => {
                changedCount++;
              },
              reload: () => {
                reloadCount++;
              },
            });
            const q = (id: string) => pop.querySelector(`#${id}`)!;

            // Null pub hides section
            sec.set(null);
            const nullHidden = q("ds-pub").hidden === true && sec.get() === null && sec.escape() === false;

            // Render initial state
            sec.set(currentPub);
            const expectedLabel = currentPub.domain ?? "Not published";
            const domainTextOk =
              q("ds-pub-domain").querySelector("span")!.textContent == expectedLabel && q("ds-pub-name").textContent == expectedLabel;
            const fieldAriaOk =
              (q("ds-pub-field").getAttribute("aria-disabled") == "true") === !h.canPublish &&
              (q("ds-pub-domain").getAttribute("aria-disabled") == "true") === !h.canPublish;
            const menuItems = q("ds-pub-menu").querySelectorAll("li");
            const spansOf = (li: (typeof menuItems)[number]) => li.querySelectorAll("span").map((s) => s.textContent);
            const menuHtmlOk =
              menuItems.length == 4 &&
              spansOf(menuItems[0]!).join("|") == "Not published" &&
              menuItems[0]!.getAttribute("aria-selected") == String(currentPub.domain == null) &&
              spansOf(menuItems[1]!).join("|") == `erga.example.com|${h.startServing ? "This document" : "Free"}` &&
              spansOf(menuItems[2]!).join("|") == "blog.example.com|Other <Blog>" &&
              spansOf(menuItems[3]!).join("|") == "docs.example.com|Free" &&
              q("ds-pub-menu").innerHTML.includes("Other &lt;Blog&gt;") &&
              menuItems[1]!.getAttribute("aria-selected") == String(currentPub.domain == "erga.example.com") &&
              menuItems[3]!.getAttribute("aria-selected") == String(currentPub.domain == "docs.example.com");
            const statusHtml = q("ds-status").innerHTML;
            const statusOk =
              !q("ds-pub").hidden &&
              domainTextOk &&
              fieldAriaOk &&
              menuHtmlOk &&
              (h.stateMode == "publishing" ? true : q("ds-publish").textContent == "Publish") &&
              (h.stateMode == "idle" && !h.startServing
                ? statusHtml.includes('class="ds-dot "') &&
                  statusHtml.includes("Choose a domain to publish") &&
                  q("ds-publish").getAttribute("aria-disabled") == "true" &&
                  q("ds-publish").getAttribute("data-tip") == (h.canPublish ? "Choose a domain first." : "Only an admin can publish.")
                : h.stateMode == "publishing"
                  ? statusHtml.includes('class="ds-dot publishing"') &&
                    statusHtml.includes("Publishing…") &&
                    q("ds-publish").textContent == "Publishing…" &&
                    q("ds-publish").getAttribute("aria-disabled") == "true" &&
                    q("ds-publish").getAttribute("data-tip") == (h.canPublish ? null : "Only an admin can publish.")
                  : h.stateMode == "failed"
                    ? statusHtml.includes('class="ds-dot failed"') &&
                      statusHtml.includes(h.failTools ? "Failed: DNS failed" : "Failed: the publish didn&#39;t finish.") &&
                      !statusHtml.includes("· version")
                    : h.stateMode == "live"
                      ? statusHtml.includes('class="ds-dot live"') &&
                        statusHtml.includes("version 3") &&
                        q("ds-publish").classList.contains("newer") == h.canPublish &&
                        q("ds-publish").getAttribute("data-tip") ==
                          (h.canPublish ? "The document is at version 5: the live site is older." : "Only an admin can publish.")
                      : true);
            const onErga = currentPub.domain == "erga.example.com";
            const barsDisabledExpected = !h.canPublish || !onErga;
            const barsTipExpected = !h.canPublish
              ? "Only an admin can publish."
              : onErga
                ? null
                : "The Erga header bar can only be shown on erga.example.com";
            const barsStateOk =
              q("ds-bars-on").disabled === barsDisabledExpected &&
              q("ds-bars").getAttribute("data-tip") === barsTipExpected &&
              q("ds-pub-domain").getAttribute("data-tip") === (h.canPublish ? null : "Only an admin can publish.");
            const renderOk = nullHidden && statusOk && barsStateOk;
            if (renderOk) observe("reach", "pub:render-states");

            if (!h.canPublish) {
              // Non-admin: controls disabled, tip explains why, click/key does not open menu or publish
              const tipOk = q("ds-pub-domain").getAttribute("data-tip") == "Only an admin can publish.";
              q("ds-pub-domain").click();
              q("ds-pub-domain").dispatch("keydown", { key: "ArrowDown" });
              q("ds-publish").click();
              await flush();
              const nonAdminOk = tipOk && q("ds-pub-menu").hidden === true && toolCalls.length == 0;
              if (nonAdminOk) observe("reach", "pub:non-admin");
              return clockOk && renderOk && nonAdminOk;
            }

            // Admin interactive flows: keyboard menu navigation (ArrowDown, ArrowUp wrap, Space/Enter, Escape) + outside/toggle close
            q("ds-pub-domain").dispatch("keydown", { key: "ArrowDown" });
            const menuOpenedByKey =
              !q("ds-pub-menu").hidden &&
              q("ds-pub-domain").getAttribute("aria-expanded") == "true" &&
              q("ds-pub-menu")
                .querySelectorAll("li")
                .filter((li) => li.classList.contains("at")).length == 1;
            const startActive = q("ds-pub-domain").getAttribute("aria-activedescendant") ?? "";
            q("ds-pub-domain").dispatch("keydown", { key: "ArrowDown" });
            const afterDown = q("ds-pub-domain").getAttribute("aria-activedescendant") ?? "";
            // Unhandled key while menu is open must NOT select/close the menu!
            q("ds-pub-domain").dispatch("keydown", { key: "a" });
            const unhandledKeyIgnored = !q("ds-pub-menu").hidden;
            q("ds-pub-domain").dispatch("keydown", { key: "ArrowUp" });
            const backToStart =
              unhandledKeyIgnored && q("ds-pub-domain").getAttribute("aria-activedescendant") == startActive && afterDown != startActive;
            // Pressing Enter on the ALREADY-selected domain closes menu without calling set_publishing!
            const callsBeforeSame = toolCalls.length;
            q("ds-pub-domain").dispatch("keydown", { key: "Enter" });
            const sameDomainNoop = q("ds-pub-menu").hidden === true && toolCalls.length == callsBeforeSame;

            // Open by ArrowUp, close by Escape (focuses pubDomain, clears aria-activedescendant)
            q("ds-pub-domain").dispatch("keydown", { key: "ArrowUp" });
            const escClosedMenu =
              !q("ds-pub-menu").hidden &&
              sec.escape() === true &&
              q("ds-pub-menu").hidden === true &&
              q("ds-pub-domain").getAttribute("aria-expanded") == "false" &&
              q("ds-pub-domain").getAttribute("aria-activedescendant") == null &&
              q("ds-pub-domain").focused &&
              sec.escape() === false;

            // Open by click, close by second click on trigger, re-open and keep open on inside pointerdown, close on outside pointerdown
            q("ds-pub-domain").click();
            const menuOpenedByClick = !q("ds-pub-menu").hidden;
            q("ds-pub-domain").click();
            const closedBySecondClick = q("ds-pub-menu").hidden === true;
            q("ds-pub-domain").click();
            pop.dispatch("pointerdown", { target: q("ds-pub-menu").querySelectorAll("li")[0]! });
            const stayedOpenInside = !q("ds-pub-menu").hidden;
            pop.dispatch("pointerdown", { target: q("ds-pub-title") });
            const closedByOutside = q("ds-pub-menu").hidden === true && closedBySecondClick && stayedOpenInside;

            // Choose another doc's domain ("blog.example.com" = index 2) -> triggers unpublish confirm first if startServing, then replace confirm!
            q("ds-pub-domain").click();
            const blogOpt = q("ds-pub-menu").querySelectorAll("li")[2]!;
            blogOpt.click();
            let confirmOk = false;
            if (h.startServing) {
              // While confirmStep is active, Publish is disabled and clicking it is a no-op!
              const pubDisabledInConfirm = q("ds-publish").getAttribute("aria-disabled") == "true";
              q("ds-publish").click();
              const step1Ok =
                pubDisabledInConfirm &&
                !q("ds-pub-confirm").hidden &&
                q("ds-pub-checks").hidden &&
                q("ds-pub-ok").focused &&
                q("ds-pub-ask").innerHTML.includes("Confirm you want to unpublish erga.example.com?") &&
                q("ds-pub-ok").textContent == "Unpublish";
              q("ds-pub-ok").click();
              const step2Ok =
                !q("ds-pub-confirm").hidden &&
                q("ds-pub-ask").innerHTML.includes("Other &lt;Blog&gt;") &&
                q("ds-pub-ok").textContent == "Link this document";
              q("ds-pub-ok").click();
              await flush();
              const setCall = toolCalls.find((c) => c.name == "set_publishing");
              confirmOk = step1Ok && step2Ok && setCall?.body.domain == "blog.example.com" && setCall.body.replace === true;
            } else {
              const askOk =
                !q("ds-pub-confirm").hidden &&
                q("ds-pub-ask").innerHTML.includes("Other &lt;Blog&gt;") &&
                q("ds-pub-ok").textContent == "Link this document";
              // Test cancel + re-open + confirm via Escape then choose "Not published" via Space key then free domain
              q("ds-pub-cancel").click();
              const cancelCleared = q("ds-pub-confirm").hidden && !q("ds-pub-checks").hidden && q("ds-pub-domain").focused;
              q("ds-pub-domain").click();
              q("ds-pub-menu").querySelectorAll("li")[2]!.click();
              const escCleared = sec.escape() === true && q("ds-pub-confirm").hidden;
              // If currently on a domain (docs.example.com), choose "Not published" (index 0) via Space key -> sends domain: ""
              let clearDomOk = true;
              if (currentPub.domain != null) {
                q("ds-pub-domain").dispatch("keydown", { key: "ArrowDown" }); // opens at index 3 (docs)
                q("ds-pub-domain").dispatch("keydown", { key: "ArrowDown" }); // wraps to index 0 (Not published)!
                q("ds-pub-domain").dispatch("keydown", { key: " " });
                await flush();
                clearDomOk = toolCalls.some((c) => c.name == "set_publishing" && c.body.domain === "");
              }
              // Choose free domain "erga.example.com" (index 1) -> no confirm needed!
              q("ds-pub-domain").click();
              q("ds-pub-menu").querySelectorAll("li")[1]!.click();
              await flush();
              const setCall = toolCalls.find((c) => c.name == "set_publishing" && c.body.domain == "erga.example.com");
              confirmOk =
                askOk &&
                cancelCleared &&
                escCleared &&
                clearDomOk &&
                setCall != null &&
                setCall.body.replace === undefined &&
                (h.failTools ? q("ds-pub-error").textContent.includes("Couldn't change it: Denied set_publishing") : true);
            }

            // Test "Not published yet" status (domain set, at: null, state: "idle") + Bars checkbox change
            failNow = false;
            currentPub = makePub({ canPublish: true, domain: "erga.example.com", bars: false, at: null, version: null, state: "linked" });
            sec.set(currentPub);
            const notPubYetOk =
              q("ds-status").innerHTML.includes("Not published yet") &&
              q("ds-publish").classList.contains("newer") &&
              q("ds-publish").getAttribute("data-tip") == "Publish the document as it is now.";
            // Open menu before bars change; when pubBusy becomes true, renderPub closes the menu!
            q("ds-pub-domain").click();
            q("ds-bars-on").checked = true;
            q("ds-bars-on").dispatch("change");
            const closedWhileBusy = q("ds-pub-menu").hidden === true && q("ds-bars-on").disabled === true;
            await flush();
            const barsCallOk = notPubYetOk && closedWhileBusy && toolCalls.some((c) => c.name == "set_publishing" && c.body.bars === true);

            // Publish click: pubBusy blocks stale sec.set() until publish_document finishes!
            failNow = h.failTools;
            let released = false;
            holdPublish = () => {
              released = true;
            };
            q("ds-publish").click();
            await flush(4);
            // While publish is in-flight, stale sec.set() must be ignored (state stays "publishing")
            sec.set(makePub({ canPublish: true, domain: "erga.example.com", state: "published", version: 1 }));
            const staleIgnoredWhileBusy =
              sec.get()?.state == "publishing" &&
              q("ds-publish").textContent == "Publishing…" &&
              q("ds-publish").getAttribute("aria-disabled") == "true";
            holdPublish?.();
            await flush();
            const postPublishOk = h.failTools
              ? q("ds-pub-error").textContent.includes("Couldn't publish: Denied publish_document")
              : sec.get()?.version == 5 &&
                !q("ds-publish").classList.contains("newer") &&
                q("ds-publish").getAttribute("data-tip") == "Publish the document as it is now.";
            const publishOk = released && staleIgnoredWhileBusy && changedCount >= 2 && reloadCount == 1 && postPublishOk;

            // reset() clears error, menu, confirm
            sec.reset();
            const resetOk = q("ds-pub-error").textContent == "" && q("ds-pub-menu").hidden && q("ds-pub-confirm").hidden;
            const adminOk =
              menuOpenedByKey &&
              backToStart &&
              sameDomainNoop &&
              escClosedMenu &&
              menuOpenedByClick &&
              closedByOutside &&
              confirmOk &&
              barsCallOk &&
              publishOk &&
              resetOk;
            if (adminOk) observe("reach", "pub:confirm-and-publish");
            return clockOk && renderOk && adminOk;
          } finally {
            env.restore();
          }
        });
        observe("pub", { ok });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "pub")?.value;
    return differs("client-pages-versions-and-publishing-safety", "pub", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "non-admin-publish-allowed-caught",
      law: "client-pages-versions-and-publishing-safety",
      history: "pub-non-admin-readonly-publishing",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "pub" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
