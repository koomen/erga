// Erga Oracle for Client Pages Settings Popover (client/pages/settings.ts) + shared helpers for client-pages.oracle.test.ts.
// Imported by dev/oracles/client/client-pages.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import type { Publishing } from "../../../client/pages/settings-publishing.ts";
import type { Settings, SettingsHost } from "../../../client/pages/settings.ts";
import type { Version, Versions } from "../../../client/pages/versions.ts";
import { EDITORS_READ_VERSIONS } from "../../../document/model/content.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { BASE_NOW, flush, mountEnv } from "./admin-dom-harness.ts";

let pagesLock: Promise<void> = Promise.resolve();
export async function withPagesLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = pagesLock;
  pagesLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

let cachedMount: ((host: SettingsHost) => Settings) | null = null;
export async function getSettingsMount(): Promise<(host: SettingsHost) => Settings> {
  if (cachedMount) return cachedMount;
  const modPath = "../../../client/pages/settings.ts";
  await import(`${modPath}?pages-settings=1`);
  cachedMount = window.ergaSettings!.mount;
  return cachedMount;
}

export const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function makePub(overrides: Partial<Publishing> = {}): Publishing {
  return {
    canPublish: true,
    domain: null,
    serving: false,
    bars: false,
    state: "free",
    at: null,
    version: null,
    error: null,
    by: null,
    locked: false,
    domains: [
      { domain: "erga.example.com", erga: true, document: null },
      { domain: "blog.example.com", erga: false, document: { id: "doc-other", title: "Other <Blog>", address: "/ada/blog" } },
      { domain: "docs.example.com", erga: false, document: null },
    ],
    ...overrides,
  };
}

export function makeVersion(n: number, overrides: Partial<Version> = {}): Version {
  return {
    id: `v${n}`,
    n,
    at: new Date(BASE_NOW - (20 - n) * 60_000).toISOString(),
    authors: ["Ada"],
    description: `Change ${n}`,
    ...overrides,
  };
}

const SettingsCaseSchema = Schema.Struct({
  scenario: Schema.Literals(["viewer-llm-and-page", "versions-apart-older-restore", "revoked-and-errors"]),
  flag: Schema.Boolean,
});
type SettingsHistory = typeof SettingsCaseSchema.Type;

defineOracle({
  id: "client.pages.settings-popover",
  owns: ["client/pages/settings.ts"],
  law: {
    id: "client-pages-settings-llm-versions-and-restore",
    statement:
      "settings.ts mounts the popover lazily, enforces Document LLM API admin/guest rules (disabling turning on when admin disabled it while allowing turning off, disabling All viewers when guests disabled, keeping retired model selectable and sending only changed keys via share_document), clears cached versions immediately on EDITORS_READ_VERSIONS revocation, renders apart published versions with a gap, loads older versions, restores versions with a 10-second Undo banner that restores the prior version without chained Undo, and debounces channel events.",
    authority: "client/pages/settings.ts",
  },
  arbitrary: Arbitrary.schema(SettingsCaseSchema),
  histories: {
    fixedSeeds: [4703, 4704],
    runs: 6,
    fixed: [
      {
        name: "settings-llm-enabled-guests-off",
        enters: ["set:popover", "set:llm-api"],
        history: { scenario: "viewer-llm-and-page", flag: true },
      },
      {
        name: "settings-llm-admin-off-already-on",
        enters: ["set:popover", "set:llm-api"],
        history: { scenario: "viewer-llm-and-page", flag: false },
      },
      {
        name: "settings-versions-apart-and-undo",
        enters: ["set:versions-gap", "set:restore-undo"],
        history: { scenario: "versions-apart-older-restore", flag: true },
      },
      {
        name: "settings-versions-restore-error",
        enters: ["set:versions-gap", "set:restore-undo"],
        history: { scenario: "versions-apart-older-restore", flag: false },
      },
      {
        name: "settings-revoked-clears-versions",
        enters: ["set:revoked-err"],
        history: { scenario: "revoked-and-errors", flag: true },
      },
      {
        name: "settings-refresh-err-keeps-versions",
        enters: ["set:revoked-err"],
        history: { scenario: "revoked-and-errors", flag: false },
      },
    ],
  },
  states: ["set:popover", "set:llm-api", "set:versions-gap", "set:restore-undo", "set:revoked-err"],
  model: (h: SettingsHistory) => ({ scenario: h.scenario }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: SettingsHistory, observe) => {
        const scenario = await withPagesLock(async () => {
          const docId = `doc-${h.scenario}-${h.flag ? 1 : 0}`;
          const calls: Array<{ name: string; body: Record<string, unknown> }> = [];
          let holdVersions: (() => void) | null = null;
          let holdOlder: (() => void) | null = null;
          let holdRestore: (() => void) | null = null;
          let failOlder = false;
          let failAround = false;
          let versionsResp: () => Response = () =>
            jsonRes({
              ok: true,
              result: {
                current: makeVersion(15, { description: null, authors: ["Ada", "Bob"] }),
                versions: Array.from({ length: 10 }, (_, i) =>
                  makeVersion(15 - i, i == 0 ? { description: null, authors: ["Ada", "Bob"] } : {})
                ),
                total: 15,
                canEdit: true,
              } satisfies Versions,
            });
          let indexTitle = "Home <Page>";
          let aboutTitle = "About";
          let lsResp: () => Response = () =>
            jsonRes({
              ok: true,
              result: {
                entries: [
                  {
                    path: "index.html",
                    type: "page",
                    head: { title: indexTitle, description: "Summary text", icon: "icon.png" },
                  },
                  { path: "about.html", type: "page", head: { title: aboutTitle } },
                  { path: "icon.png", type: "file" },
                  { path: "style.css", type: "file" },
                ],
                canEdit: true,
                index: "index.html",
                title: "Doc Title",
                publishing: makePub({
                  canPublish: true,
                  domain: "erga.example.com",
                  version: h.scenario == "versions-apart-older-restore" ? 3 : 15,
                }),
                access: {
                  llmApi: h.flag
                    ? {
                        enabled: true,
                        on: false,
                        model: "sonnet",
                        models: ["sonnet", "gpt-6-luna"],
                        who: "signed_in",
                        guests: false,
                        note: null,
                      }
                    : {
                        enabled: false,
                        on: true,
                        model: "opus",
                        models: ["gpt-6-luna"],
                        who: "all",
                        guests: false,
                        note: "Disabled by admin",
                      },
                },
              },
            });
          let shareResp: (body: Record<string, unknown>) => Response = (body) =>
            jsonRes({
              ok: true,
              result: {
                llmApi: {
                  enabled: body.llm_api !== false,
                  on: body.llm_api ?? true,
                  model: body.llm_api_model ?? "sonnet",
                  models: ["sonnet", "gpt-6-luna"],
                  who: body.llm_api_who ?? "signed_in",
                  guests: true,
                  note: null,
                },
              },
            });
          let restoreResp: (body: Record<string, unknown>) => Response = (body) =>
            jsonRes({
              ok: true,
              result: { current: makeVersion(body.version == "v16" ? 18 : 17, { description: null }) },
            });

          const env = mountEnv({
            fetch: async (url, init) => {
              const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
              const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              calls.push({ name, body });
              if (name == "versions") {
                if (body.before == "v6" && body.limit == 5) {
                  if (failAround) return jsonRes({ ok: false, error: "Around 502" }, 502);
                  return jsonRes({
                    ok: true,
                    result: {
                      current: makeVersion(15),
                      versions: [makeVersion(5), makeVersion(4), makeVersion(3), makeVersion(2)],
                      total: 15,
                      canEdit: true,
                    },
                  });
                }
                if (body.before) {
                  if (holdOlder) {
                    await new Promise<void>((r) => {
                      const done = holdOlder!;
                      holdOlder = () => {
                        done();
                        r();
                      };
                    });
                  }
                  if (failOlder) return jsonRes({ ok: false, error: "Older 500" }, 500);
                  return jsonRes({
                    ok: true,
                    result: {
                      current: makeVersion(15),
                      versions:
                        body.before == "v2"
                          ? [makeVersion(1)]
                          : [makeVersion(5), makeVersion(4), makeVersion(3), makeVersion(2), makeVersion(1)],
                      total: 15,
                      canEdit: true,
                    },
                  });
                }
                if (holdVersions) {
                  await new Promise<void>((r) => {
                    const done = holdVersions!;
                    holdVersions = () => {
                      done();
                      r();
                    };
                  });
                }
                return versionsResp();
              }
              if (name == "ls") return lsResp();
              if (name == "share_document") return shareResp(body);
              if (name == "restore_version") {
                if (holdRestore) {
                  await new Promise<void>((r) => {
                    const done = holdRestore!;
                    holdRestore = () => {
                      done();
                      r();
                    };
                  });
                }
                return restoreResp(body);
              }
              if (name == "set_head") {
                const nextTitle = String(body.title ?? "Updated Title");
                if (body.path == "about.html") aboutTitle = nextTitle;
                else indexTitle = nextTitle;
                return jsonRes({ ok: true, result: { head: { title: nextTitle, description: "New desc" } } });
              }
              return jsonRes({ ok: true, result: {} });
            },
          });

          try {
            const mount = await getSettingsMount();
            if (h.scenario == "viewer-llm-and-page" && !h.flag) {
              const m = env.doc.createElement("meta");
              m.setAttribute("name", "erga-page");
              m.setAttribute("content", "about.html");
              env.head.append(m);
            }
            if (h.scenario == "revoked-and-errors" && h.flag) {
              holdVersions = () => {};
            }
            const anchor = env.doc.createElement("button");
            anchor.id = "btn-settings";
            anchor.rect = { top: 0, left: 900, right: 940, bottom: 32, width: 40, height: 32 };
            env.body.append(anchor);
            const toggles: boolean[] = [];
            const inst = mount({
              docId,
              query: "",
              anchor: anchor as unknown as HTMLElement,
              onToggle: (open) => toggles.push(open),
            });
            const pop = env.doc.getElementById("doc-settings")!;
            const q = (id: string) => pop.querySelector(`#${id}`)!;
            let skeletonOk = true;
            if (holdVersions) {
              inst.toggle(true);
              skeletonOk = q("ds-list").innerHTML.includes("ds-skel") && q("ds-total").textContent == "" && q("ds-foot").hidden === true;
              inst.toggle(false);
              (holdVersions as () => void)();
              holdVersions = null;
            }
            await flush();

            if (h.scenario == "viewer-llm-and-page") {
              // Popover open/close, positioning, resize, outside/anchor pointerdown, escape -> publishing first, debounced events, pointerenter throttle, 30s ticker
              const styleInjected = env.head.querySelector("#ds-style") !== null;
              inst.toggle(); // no-arg toggle opens!
              const opened =
                inst.isOpen() &&
                !pop.hidden &&
                pop.focused &&
                pop.className == "help ds" &&
                pop.getAttribute("role") == "dialog" &&
                pop.getAttribute("aria-labelledby") == "ds-title" &&
                q("ds-llm").getAttribute("aria-description") == q("ds-llm").getAttribute("data-tip") &&
                q("ds-pub-domain").getAttribute("aria-description") == null &&
                q("ds-list")
                  .querySelectorAll("li[data-n]")
                  .slice(0, 3)
                  .map((li) => li.dataset.n)
                  .join(",") == "15,14,13" &&
                anchor.getAttribute("aria-expanded") == "true" &&
                pop.style["--ds-right"] == "80px" &&
                toggles.join(",") == "true";
              anchor.rect = { top: 0, left: 950, right: 990, bottom: 32, width: 40, height: 32 };
              env.winEl.dispatch("resize");
              const resized = pop.style["--ds-right"] == "30px";
              // Page details rendered with escaped title & icon (flag=true: index.html with icon; flag=false: about.html via meta, no icon)
              const pageOk = h.flag
                ? !q("ds-page").hidden &&
                  q("ds-page-tab").innerHTML.includes("Home &lt;Page&gt;") &&
                  q("ds-page-tab").innerHTML.includes("<img") &&
                  q("ds-page-desc").textContent == "Summary text"
                : !q("ds-page").hidden &&
                  q("ds-page-tab").innerHTML.includes("About") &&
                  q("ds-page-tab").innerHTML.includes('<span class="ds-page-icon"></span>');

              // Relative-time 30s ticker updates meta while open!
              const metaBefore = q("ds-list").querySelector(".ds-meta")!.textContent;
              await env.clock.advance(60_000);
              const metaAfter = q("ds-list").querySelector(".ds-meta")!.textContent;
              const tickerOk =
                metaBefore != metaAfter && q("ds-list").innerHTML.includes("Describing the changes…") && metaBefore.includes("Ada, Bob");

              // Escape delegates to publishing.escape() first when pub menu is open, then closes popover!
              q("ds-pub-domain").click();
              const escDelegated = inst.escape() === true && inst.isOpen() && q("ds-pub-menu").hidden === true;
              const escClosed = escDelegated && inst.escape() === true && !inst.isOpen() && anchor.focused && inst.escape() === false;

              // Open, pointerdown on anchor stays open, pointerdown outside closes popover
              inst.toggle(true);
              env.docEl.dispatch("pointerdown", { target: anchor });
              const anchorKeptOpen = inst.isOpen();
              const outside = env.doc.createElement("div");
              env.body.append(outside);
              env.docEl.dispatch("pointerdown", { target: outside });
              const outsideClosed =
                anchorKeptOpen &&
                !inst.isOpen() &&
                !inst.contains(outside as unknown as Node) &&
                inst.contains(q("ds-title") as unknown as Node);

              // Event debounce: burst of "versions" + "publishing" + "tree" + "other" -> 1 versions + 1 ls after 120ms
              const vBefore = calls.filter((c) => c.name == "versions").length;
              const lsBefore = calls.filter((c) => c.name == "ls").length;
              inst.event("versions");
              inst.event("versions");
              inst.event("publishing");
              inst.event("tree");
              inst.event("other");
              await env.clock.advance(150);
              const debouncedOk =
                calls.filter((c) => c.name == "versions").length == vBefore + 1 &&
                calls.filter((c) => c.name == "ls").length == lsBefore + 1;

              // Pointerenter pre-refresh throttled to 2000ms (and ignored while open!)
              await env.clock.advance(2500);
              const vPre = calls.filter((c) => c.name == "versions").length;
              anchor.dispatch("pointerenter");
              anchor.dispatch("focus"); // throttled (< 2000ms)!
              await flush();
              const preRefreshOk = calls.filter((c) => c.name == "versions").length == vPre + 1;

              // Edit page details button closes popover, opens #erga-page-head dialog with filtered images, and saves via set_head
              inst.toggle(true);
              q("ds-page-edit").click();
              const headDlg = env.doc.getElementById("erga-page-head");
              let headOk = false;
              if (headDlg && !inst.isOpen()) {
                const imgs = headDlg.querySelectorAll("#ph-images option").map((o) => o.value);
                const titleIn = headDlg.querySelector("#ph-title")!;
                titleIn.value = "Updated Title";
                titleIn.dispatch("input");
                headDlg.querySelector("form")!.dispatch("submit");
                await flush();
                headOk =
                  imgs.join(",") == "icon.png" &&
                  calls.some((c) => c.name == "set_head" && c.body.path == (h.flag ? "index.html" : "about.html")) &&
                  q("ds-page-tab").innerHTML.includes("Updated Title");
              }

              const popOk =
                styleInjected &&
                opened &&
                resized &&
                pageOk &&
                tickerOk &&
                escClosed &&
                outsideClosed &&
                debouncedOk &&
                preRefreshOk &&
                headOk;
              if (popOk) observe("reach", "set:popover");

              // Viewer settings (Document LLM API)
              inst.toggle(true);
              const llmOn = q("ds-llm-on");
              const llmWho = q("ds-llm-who");
              const llmModel = q("ds-llm-model");
              const allOpt = llmWho.querySelector('option[value="all"]')!;
              const groups = llmModel
                .querySelectorAll("optgroup")
                .map(
                  (g) =>
                    `${g.getAttribute("label")}:${g
                      .querySelectorAll("option")
                      .map((o) => o.value)
                      .join(",")}`
                )
                .join("|");
              const initLlmOk = h.flag
                ? !llmOn.checked &&
                  !llmOn.disabled &&
                  llmWho.hidden &&
                  allOpt.disabled &&
                  llmModel.options.length == 2 &&
                  groups == "Anthropic:sonnet|OpenAI:gpt-6-luna"
                : llmOn.checked &&
                  !llmOn.disabled && // admin off, but document already on -> allowed to turn OFF!
                  !llmWho.hidden &&
                  !allOpt.disabled && // who=="all" stays selectable even when guests==false!
                  groups == "Anthropic:opus|OpenAI:gpt-6-luna" &&
                  q("ds-llm-note").textContent == "Disabled by admin";

              // Toggle llmOn, change model, change who (each sends ONLY its own field!)
              llmOn.checked = !llmOn.checked;
              llmOn.dispatch("change");
              await flush();
              // For !h.flag, turning llmOn OFF while enabled==false now disables llmOn (cannot turn back ON!)
              const disabledAfterOff = h.flag ? true : llmOn.disabled === true;
              llmModel.value = "gpt-6-luna";
              llmModel.dispatch("change");
              await flush();
              llmWho.value = "all";
              llmWho.dispatch("change");
              await flush();
              const shareCalls = calls.filter((c) => c.name == "share_document");
              // Error branch on share_document
              shareResp = () => jsonRes({ ok: false, error: "Forbidden model" }, 403);
              llmModel.value = "sonnet";
              llmModel.dispatch("change");
              await flush();
              const llmErrOk = q("ds-agent-error").textContent.includes("Couldn't change it: Forbidden model");

              // Older versions button in normal (non-apart) view: shows "The latest 10 of 15.", loads older v5..v1, handles error!
              const footTextOk = !q("ds-foot").hidden && q("ds-foot-text").textContent == "The latest 10 of 15.";
              failOlder = !h.flag;
              let releasedOlder = false;
              holdOlder = () => {
                releasedOlder = true;
              };
              q("ds-older").click();
              await flush(4);
              const olderBusyOk = q("ds-older").textContent == "Loading…" && q("ds-older").getAttribute("aria-disabled") == "true";
              (holdOlder as () => void)();
              holdOlder = null;
              await flush();
              const olderDoneOk =
                footTextOk &&
                releasedOlder &&
                olderBusyOk &&
                q("ds-older").textContent == "Show older versions" &&
                (h.flag
                  ? q("ds-foot").hidden === true && q("ds-list").querySelectorAll("li").length == 15
                  : q("ds-hist-error").textContent.includes("Couldn't load older versions: Older 500"));

              const llmOk =
                initLlmOk &&
                disabledAfterOff &&
                shareCalls.length == 3 &&
                Object.keys(shareCalls[0]!.body).sort().join(",") == "document,llm_api" &&
                Object.keys(shareCalls[1]!.body).sort().join(",") == "document,llm_api_model" &&
                Object.keys(shareCalls[2]!.body).sort().join(",") == "document,llm_api_who" &&
                llmErrOk &&
                olderDoneOk;
              if (llmOk) observe("reach", "set:llm-api");
              inst.toggle(false);
              return popOk && llmOk ? h.scenario : "bad";
            }

            if (h.scenario == "versions-apart-older-restore") {
              inst.toggle(true);
              // Published v3 is older than latest 10 (v15..v6) -> apart() loads around v3 (before: "v6", limit: 5 -> v5..v2) and renders gap!
              const listHtml = q("ds-list").innerHTML;
              const gapOk =
                listHtml.includes("ds-gap") &&
                listHtml.includes("… 5 more") &&
                listHtml.includes('<span class="ds-tag live">Published</span>') &&
                q("ds-total").textContent == "15 in all" &&
                !q("ds-foot").hidden &&
                q("ds-foot-text").textContent == "9 of 15.";
              // Click Show older versions -> loads v1 and hides footer!
              q("ds-older").click();
              await flush();
              const olderToOneOk = gapOk && q("ds-foot").hidden === true;
              if (olderToOneOk) observe("reach", "set:versions-gap");

              // Restore v14 -> while in-flight shows busy button and ignores second click; preserves focus on [data-restore]!
              if (!h.flag) {
                restoreResp = () => jsonRes({ ok: false, error: "conflict" }, 409);
              }
              let releasedRestore = false;
              holdRestore = () => {
                releasedRestore = true;
              };
              const restoreBtn = q("ds-list").querySelector('[data-restore="v14"]')!;
              env.doc.activeElement = restoreBtn;
              restoreBtn.click();
              await flush(4);
              const busyBtn = q("ds-list").querySelector('[data-restore="v14"]')!;
              const busyRestoreOk = busyBtn.classList.contains("busy") && busyBtn.textContent == "Restoring…" && busyBtn.focused;
              // Second click while restoring is ignored!
              q("ds-list").querySelector('[data-restore="v13"]')!.click();
              (holdRestore as () => void)();
              holdRestore = null;
              await flush();

              let restoreUndoOk = false;
              if (h.flag) {
                const bannerShown = !q("ds-restored").hidden && q("ds-restored").querySelector("span")!.textContent == "Restored v14.";
                // Click Undo -> restores v16 (r.current.n - 1) and does NOT offer chained Undo
                q("ds-undo").click();
                await flush();
                const undoCalls = calls.filter((c) => c.name == "restore_version");
                // Also test Undo banner auto-expires after 10_000 ms!
                q("ds-list").querySelector('[data-restore="v13"]')!.click();
                await flush();
                const shownAgain = !q("ds-restored").hidden;
                await env.clock.advance(10_000);
                const expiredAfter10s = q("ds-restored").hidden === true;
                restoreUndoOk =
                  releasedRestore &&
                  busyRestoreOk &&
                  bannerShown &&
                  undoCalls.length == 2 &&
                  undoCalls[0]!.body.version == "v14" &&
                  undoCalls[1]!.body.version == "v16" &&
                  shownAgain &&
                  expiredAfter10s;
              } else {
                restoreUndoOk =
                  releasedRestore && busyRestoreOk && q("ds-hist-error").textContent.includes("Couldn't restore version 14: conflict");
              }
              if (restoreUndoOk) observe("reach", "set:restore-undo");
              inst.toggle(false);
              return olderToOneOk && restoreUndoOk ? h.scenario : "bad";
            }

            // revoked-and-errors: EDITORS_READ_VERSIONS clears cached data; other refresh errors keep data & show banner;
            // also check total==1 + canEdit==false + access==null + missing shownPage + loadAround error!
            inst.toggle(true);
            const hadListBefore = q("ds-list").querySelectorAll("li").length > 0;
            versionsResp = () => jsonRes({ ok: false, error: h.flag ? EDITORS_READ_VERSIONS : "Temporary 503" }, h.flag ? 403 : 503);
            inst.event("versions");
            await env.clock.advance(150);
            const errCheckOk =
              skeletonOk &&
              hadListBefore &&
              (h.flag
                ? q("ds-list").innerHTML == "" &&
                  q("ds-hist-error").textContent.includes(`Couldn't load the versions: ${EDITORS_READ_VERSIONS}`)
                : q("ds-list").querySelectorAll("li").length > 0 &&
                  q("ds-hist-error").textContent.includes("Couldn't refresh the versions: Temporary 503"));

            // Re-open with total=1, canEdit=false, access=null, empty entries -> hides agentSec, pageSec, restore buttons, total!
            inst.toggle(false);
            versionsResp = () =>
              jsonRes({
                ok: true,
                result: { current: makeVersion(1), versions: [makeVersion(1)], total: 1, canEdit: false } satisfies Versions,
              });
            lsResp = () =>
              jsonRes({
                ok: true,
                result: { entries: [], canEdit: false, index: "index.html", title: "Empty", publishing: null, access: null },
              });
            inst.event("versions");
            inst.event("tree");
            await env.clock.advance(150);
            inst.toggle(true);
            const readOnlyOk =
              q("ds-agent").hidden === true &&
              q("ds-page").hidden === true &&
              q("ds-total").textContent == "" &&
              q("ds-list").querySelectorAll("[data-restore]").length == 0 &&
              q("ds-list").querySelectorAll("li").length == 1;

            // loadAround error shows "Couldn't load the published version: ..."
            failAround = true;
            versionsResp = () =>
              jsonRes({
                ok: true,
                result: {
                  current: makeVersion(15),
                  versions: Array.from({ length: 10 }, (_, i) => makeVersion(15 - i)),
                  total: 15,
                  canEdit: true,
                } satisfies Versions,
              });
            lsResp = () =>
              jsonRes({
                ok: true,
                result: {
                  entries: [],
                  canEdit: true,
                  index: "index.html",
                  title: "Doc",
                  publishing: makePub({ domain: "erga.example.com", version: 3 }),
                  access: null,
                },
              });
            inst.event("versions");
            inst.event("publishing");
            await env.clock.advance(150);
            const aroundErrOk = q("ds-hist-error").textContent.includes("Couldn't load the published version: Around 502");

            const revokedOk = errCheckOk && readOnlyOk && aroundErrOk;
            if (revokedOk) observe("reach", "set:revoked-err");
            inst.toggle(false);
            return revokedOk ? h.scenario : "bad";
          } finally {
            env.restore();
          }
        });
        observe("settings", { scenario });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "settings")?.value;
    return differs("client-pages-settings-llm-versions-and-restore", "settings", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "revoked-versions-retained-caught",
      law: "client-pages-settings-llm-versions-and-restore",
      history: "settings-revoked-clears-versions",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "settings" ? { ...o, value: { scenario: "bad" } } : o)),
    },
  ],
});
