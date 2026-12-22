// Erga Oracle for the Document settings panel (client/pages/settings.ts and its parts, settings-versions.ts,
// settings-access.ts and settings-template.ts; client/pages/versions.ts): the Versions list's window, and the rest of
// the panel: Viewer settings (with a toy), Page details, Restore and Undo, what it says when a read fails, and the
// popover. The panel's histories are in ./pages-settings-panel.ts and ./pages-settings-flows.ts. Imported by
// dev/oracles/client/pages-laws.ts.
//
// Survivors: 378 of the 410 faults that gaps.ts planted in settings.ts, before settings-versions.ts and
// settings-access.ts were apart from it, are caught, by this law and the law of the failed reads
// (./pages-settings-errors.ts) together.
//   - The style sheet, and the popover's tag and class names (7): no history reads the CSS, each one mounts on a new
//     page (where there is no style sheet yet), and the fake page takes any tag.
//   - `?? null` and `?? ""` where undefined does the same (5): the current version for Publish (`now != null`), the
//     published version (`published == null`, and no row's number equals undefined), ls's publishing (`!pub`) and
//     access (`!access`), and the <meta> that names the page (`"" || index`).
//   - `if (vstate.data) render()` as always, after a change of publishing and after ls (2): with no versions read,
//     render draws the placeholder or the load error, which a popover that opens draws too.
//   - Show older versions' first line (3): no versions and no oldest row come together; and `oldest.n <= 1` matters
//     only at version 1, where the footer with the button is hidden.
//   - The answer of the read around a published version (3): after a refusal the changed line throws in a promise
//     that nothing waits for, and the list and the error line are the same; an answer for another published version
//     is refused by applyAround itself.
//   - Edit's first line (2): it differs with no page shown, and then the section with Edit is hidden.
//   - `if (back == null) return` not taken (1): it writes the text of a note that is hidden. `if (undoTo)` as always
//     (1): with nothing to undo the note with Undo is hidden.
//   - `{ block: "nearest" }` (1): the fake page's scrollIntoView takes no options.
//   - The `+` between the gap's row and a version's row (1): the tool changes a `+` of numbers only; these are strings.
//   - `?? 1` for the oldest row of an empty list (1): `undefined > 1` is false too. The focused button's index with no
//     button focused (1): indexOf gives -1 too.
//   - Focus and scroll kept while the popover is hidden (3): nothing in a hidden popover has the focus, and the scroll
//     position written back is the one just read.
//   - `if (!pop.hidden) position()` as always at a resize (1): a hidden popover is placed again as it opens.
//
// Survivors: all 100 faults that gaps.ts plants in versions.ts are caught.

import { Arbitrary, Schema } from "effect";
import {
  apartVersion,
  applyAround,
  applyOlder,
  applyRefresh,
  EMPTY_VERSIONS,
  RECENT,
  refreshLimit,
  syncPublished,
  type Version,
  type Versions,
  visibleVersions,
} from "../../../client/pages/versions.ts";
import { EDITORS_READ_VERSIONS } from "../../../document/model/content.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { flush, mountEnv } from "./admin-dom-harness.ts";
import { errorsScene, popoverScene, restoreScene, sharingScene, templateScene } from "./pages-settings-flows.ts";
import { type Check, pageScene, type ViewerRow, viewerScene, viewerToy } from "./pages-settings-panel.ts";
import { getSettingsMount, jsonRes, makePub, makeVersion, withPagesLock } from "./pages-settings.ts";

/** The histories of the rest of the panel (./pages-settings-panel.ts, ./pages-settings-flows.ts), by mode. */
const SCENES = {
  page: pageScene,
  restore: restoreScene,
  errors: errorsScene,
  popover: popoverScene,
  sharing: sharingScene,
  template: templateScene,
};

const VersionsWindowSchema = Schema.Struct({
  mode: Schema.Literals([
    "normal",
    "apart",
    "jump",
    "scroll-focus",
    "viewer",
    "page",
    "restore",
    "errors",
    "popover",
    "sharing",
    "template",
  ]),
  startTotal: Schema.Int.check(Schema.isBetween({ minimum: 18, maximum: 55 })),
  refreshesBefore: Schema.Int.check(Schema.isBetween({ minimum: 3, maximum: 18 })),
  olderPresses: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  refreshesAfter: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 12 })),
  /** Mode "viewer": what the person and the server do, in order (./pages-settings-panel.ts, viewerToy). */
  steps: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }))).check(Schema.isMaxLength(24)),
});
type VersionsWindowHistory = typeof VersionsWindowSchema.Type;

defineOracle({
  id: "client.pages.settings-versions-window",
  owns: [
    "client/pages/settings.ts",
    "client/pages/settings-versions.ts",
    "client/pages/settings-access.ts",
    "client/pages/settings-template.ts",
    "client/pages/versions.ts",
  ],
  law: {
    id: "client-pages-settings-versions-bounded-window",
    statement:
      "Refreshes of Document settings (channel versions events and 2s pointerenter/focus pre-refreshes) never grow the Versions list on their own: shown count stays at RECENT (10) until Show older versions is pressed, grows by RECENT per press (staying contiguous and bounded across subsequent refreshes, concurrent loadOlder races, and large version jumps), keeps an apart published version at 5 latest + gap + 5 around + explicitly loaded older versions (collapsing cleanly without holes on publish), and preserves popover scroll position and sane focus on redraw. The rest of the panel holds too: each Viewer settings control sends only its own change, and then shows what the server answered or its refusal (the toy: viewerToy); Page details show the page open now, and Edit opens that page's; Restore sends that version, offers Undo for 10 seconds, and Undo restores the version from just before; a read that fails says so under the list, and a late answer never writes over a newer one; Escape or a press outside closes the popover. Advanced's Template box asks only while its row is open, sends its one change, is off while the answer is on its way, and shows the server's answer; a refusal is said and leaves the box as it was.",
    authority: "client/pages/settings.ts, client/pages/settings-versions.ts, client/pages/settings-access.ts, client/pages/versions.ts",
  },
  arbitrary: Arbitrary.schema(VersionsWindowSchema),
  histories: {
    fixedSeeds: [4705, 4706],
    runs: 8,
    fixed: [
      {
        name: "busy-doc-2433-refreshes-stay-at-recent",
        enters: ["win:normal"],
        history: { mode: "normal", startTotal: 2400, refreshesBefore: 33, olderPresses: 2, refreshesAfter: 12, steps: [] },
      },
      {
        name: "apart-published-refreshes-and-publish-collapse",
        enters: ["win:apart"],
        history: { mode: "apart", startTotal: 35, refreshesBefore: 12, olderPresses: 1, refreshesAfter: 8, steps: [] },
      },
      {
        name: "concurrent-older-race-and-large-jump",
        enters: ["win:jump"],
        history: { mode: "jump", startTotal: 25, refreshesBefore: 4, olderPresses: 1, refreshesAfter: 5, steps: [] },
      },
      {
        name: "scroll-and-focus-preserved-across-refreshes",
        enters: ["win:scroll-focus"],
        history: { mode: "scroll-focus", startTotal: 22, refreshesBefore: 3, olderPresses: 1, refreshesAfter: 2, steps: [] },
      },
      {
        // Off, for signed-in viewers, on a server that lets no one else: every rule of the toy, a refusal, a re-open.
        name: "viewer-settings-send-one-change-and-show-the-answer",
        enters: ["win:viewer"],
        history: {
          mode: "viewer",
          startTotal: 20,
          refreshesBefore: 3,
          olderPresses: 1,
          refreshesAfter: 1,
          steps: [0, 2, 5, 2, 5, 1, 6, 1, 3, 0, 8, 4, 0, 0, 4, 7, 0, 7, 2, 0, 2, 2],
        },
      },
      {
        // On, on a server that lets everyone: all viewers, then the server stops that; a model change refused.
        name: "viewer-settings-all-viewers-and-a-refused-model",
        enters: ["win:viewer"],
        history: {
          mode: "viewer",
          startTotal: 21,
          refreshesBefore: 3,
          olderPresses: 1,
          refreshesAfter: 1,
          steps: [9, 5, 2, 2, 6, 3, 1, 1, 4, 0, 7, 7, 4, 0, 9],
        },
      },
      {
        name: "page-details-of-the-document's-page-edited-and-saved",
        enters: ["win:page"],
        history: { mode: "page", startTotal: 20, refreshesBefore: 3, olderPresses: 1, refreshesAfter: 1, steps: [] },
      },
      {
        name: "page-details-of-another-page-read-only",
        enters: ["win:page"],
        history: { mode: "page", startTotal: 21, refreshesBefore: 3, olderPresses: 2, refreshesAfter: 1, steps: [] },
      },
      {
        name: "page-details-of-a-page-made-since",
        enters: ["win:page"],
        history: { mode: "page", startTotal: 22, refreshesBefore: 3, olderPresses: 3, refreshesAfter: 1, steps: [] },
      },
      {
        name: "restore-undo-and-refusal-with-edits-since",
        enters: ["win:restore"],
        history: { mode: "restore", startTotal: 24, refreshesBefore: 3, olderPresses: 2, refreshesAfter: 1, steps: [] },
      },
      {
        name: "restore-undo-and-refusal-of-a-clean-document",
        enters: ["win:restore"],
        history: { mode: "restore", startTotal: 31, refreshesBefore: 4, olderPresses: 1, refreshesAfter: 1, steps: [] },
      },
      {
        name: "failed-reads-say-so-where-they-failed",
        enters: ["win:errors"],
        history: { mode: "errors", startTotal: 22, refreshesBefore: 3, olderPresses: 1, refreshesAfter: 1, steps: [] },
      },
      {
        name: "popover-gear-escape-outside-press-events-publish",
        enters: ["win:popover"],
        history: { mode: "popover", startTotal: 30, refreshesBefore: 3, olderPresses: 1, refreshesAfter: 4, steps: [] },
      },
      {
        name: "sharing-the-owners-switch-and-nobody-elses",
        enters: ["win:sharing"],
        history: { mode: "sharing", startTotal: 20, refreshesBefore: 3, olderPresses: 1, refreshesAfter: 1, steps: [] },
      },
      {
        name: "advanced-the-template-box-asks-sends-and-shows-the-servers-answer",
        enters: ["win:template"],
        history: { mode: "template", startTotal: 20, refreshesBefore: 3, olderPresses: 1, refreshesAfter: 1, steps: [] },
      },
    ],
  },
  states: [
    "win:normal",
    "win:apart",
    "win:jump",
    "win:scroll-focus",
    "win:viewer",
    "win:page",
    "win:restore",
    "win:errors",
    "win:popover",
    "win:sharing",
    "win:template",
  ],
  // Viewer settings have a toy (viewerToy): what the panel sends and shows after each step. The rest is checked as it
  // runs.
  model: (h): { window: { ok: true }; viewer: ViewerRow[] | null } => ({
    window: { ok: true },
    viewer: h.mode == "viewer" ? viewerToy(h) : null,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: VersionsWindowHistory, observe) => {
        const result = await withPagesLock(async () => {
          const bad: string[] = [];
          const check: Check = (cond, msg) => {
            if (!cond) bad.push(msg);
          };
          if (h.mode == "viewer" || h.mode in SCENES) {
            if (h.mode == "viewer") observe("viewer", await viewerScene(h, check));
            else await SCENES[h.mode as keyof typeof SCENES](h, check);
            if (bad.length == 0) observe("reach", `win:${h.mode}`);
            return bad.length == 0 ? { ok: true } : { ok: false, bad };
          }
          const range = (from: number, count: number, descOf?: (n: number) => string | null): Version[] => {
            const out: Version[] = [];
            for (let n = from; n >= 1 && out.length < count; n--) {
              out.push(makeVersion(n, descOf ? { description: descOf(n) } : {}));
            }
            return out;
          };

          // Pure versions.ts boundary invariants (empty state, out-of-order sorting, published == oldestRecent, refreshLimit)
          check(apartVersion(null, 3) === null && apartVersion(null, null) === null, "apartVersion(null)");
          check(visibleVersions(EMPTY_VERSIONS).length == 0, "visibleVersions(EMPTY)");
          check(applyOlder(EMPTY_VERSIONS, [makeVersion(1)]) === EMPTY_VERSIONS, "applyOlder(EMPTY)");
          check(applyAround(EMPTY_VERSIONS, 3, [makeVersion(3)]) === EMPTY_VERSIONS, "applyAround(EMPTY)");
          const unsortedData: Versions = {
            current: makeVersion(20),
            versions: [
              makeVersion(11),
              makeVersion(15),
              makeVersion(12),
              makeVersion(19),
              makeVersion(13),
              makeVersion(18),
              makeVersion(14),
              makeVersion(17),
              makeVersion(16),
              makeVersion(20),
            ],
            total: 20,
            canEdit: true,
          };
          check(apartVersion(unsortedData, 11) === null, "published == oldestRecent must not be apart");
          check(apartVersion(unsortedData, 10) === 10, "published < oldestRecent must be apart");
          const s0 = applyRefresh(EMPTY_VERSIONS, unsortedData, null);
          check(
            visibleVersions(s0)
              .map((v) => v.n)
              .join(",") == "20,19,18,17,16,15,14,13,12,11",
            "unsorted latest sorted desc"
          );
          check(applyOlder(s0, []) === s0, "applyOlder empty fetched is noop");
          check(applyAround(s0, 5, [makeVersion(5)]) === s0, "applyAround mismatched apart is noop");
          check(refreshLimit(s0) === undefined, "refreshLimit unexpanded");
          const s1 = applyOlder(s0, [makeVersion(8), makeVersion(10), makeVersion(9)]);
          check(
            visibleVersions(s1)
              .slice(10)
              .map((v) => v.n)
              .join(",") == "10,9,8",
            "unsorted older sorted desc"
          );
          check(refreshLimit(s1) === 20, "refreshLimit 1 page");
          check(syncPublished(s1, null) === s1, "syncPublished unchanged preserves state");
          const sApart = applyRefresh(EMPTY_VERSIONS, unsortedData, 5);
          check(refreshLimit(sApart) === undefined, "refreshLimit apart is undefined");
          const sMany = { ...s1, olderPages: 12 };
          check(refreshLimit(sMany) === 100, "refreshLimit capped at 100");
          const sUnsortedTail = {
            ...s1,
            older: new Map([
              [8, makeVersion(8)],
              [10, makeVersion(10)],
              [9, makeVersion(9)],
            ]),
          };
          check(
            visibleVersions(sUnsortedTail)
              .slice(10)
              .map((v) => v.n)
              .join(",") == "10,9,8",
            "visibleVersions sorts older map desc"
          );

          let total = h.startTotal;
          let pubVersion: number | null = h.mode == "apart" ? Math.max(4, h.startTotal - 16) : h.mode == "jump" ? h.startTotal - 8 : null;
          let ignoreLimit = false;
          let canEdit = true;
          let holdVersions: (() => void) | null = null;
          let holdOlder: (() => void) | null = null;
          let aroundCalls = 0;
          let revokeVersions = false;
          let headDesc: string | null = `Change ${total}`;
          const customDesc = new Map<number, string>();
          const refreshLimitsSeen: (number | undefined)[] = [];

          const env = mountEnv({
            fetch: async (url, init) => {
              const name = decodeURIComponent(String(url).split("/api/tools/")[1]?.split("?")[0] ?? "");
              const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
              if (name == "versions") {
                if (revokeVersions) return jsonRes({ ok: false, error: EDITORS_READ_VERSIONS }, 403);
                const rawLimit = typeof body.limit == "number" ? body.limit : RECENT;
                const limit = ignoreLimit && !body.before ? RECENT : Math.max(1, Math.min(100, rawLimit));
                if (typeof body.before == "string") {
                  const b = Number(body.before.replace(/^v/, ""));
                  if (body.limit == 5) {
                    aroundCalls++;
                    return jsonRes({
                      ok: true,
                      result: {
                        current: makeVersion(total, { description: headDesc }),
                        versions: range(Math.min(total, b - 1), 5, (n) => customDesc.get(n) ?? `Change ${n}`),
                        total,
                        canEdit,
                      } satisfies Versions,
                    });
                  }
                  if (holdOlder) {
                    await new Promise<void>((r) => {
                      const done = holdOlder!;
                      holdOlder = () => {
                        done();
                        r();
                      };
                    });
                  }
                  return jsonRes({
                    ok: true,
                    result: {
                      current: makeVersion(total, { description: headDesc }),
                      versions: range(Math.min(total, b - 1), limit),
                      total,
                      canEdit,
                    } satisfies Versions,
                  });
                }
                refreshLimitsSeen.push(typeof body.limit == "number" ? body.limit : undefined);
                if (holdVersions) {
                  await new Promise<void>((r) => {
                    const done = holdVersions!;
                    holdVersions = () => {
                      done();
                      r();
                    };
                  });
                }
                return jsonRes({
                  ok: true,
                  result: {
                    current: makeVersion(total, { description: headDesc }),
                    versions: range(total, limit, (n) => (n == total ? headDesc : (customDesc.get(n) ?? `Change ${n}`))),
                    total,
                    canEdit,
                  } satisfies Versions,
                });
              }
              if (name == "restore_version") {
                total++;
                headDesc = `Restored ${body.version}`;
                return jsonRes({ ok: true, result: { current: makeVersion(total, { description: headDesc }) } });
              }
              if (name == "ls") {
                return jsonRes({
                  ok: true,
                  result: {
                    entries: [{ path: "index.html", type: "page", head: { title: "Doc" } }],
                    canEdit,
                    index: "index.html",
                    title: "Doc",
                    publishing: makePub({ domain: "erga.example.com", version: pubVersion }),
                    access: null,
                  },
                });
              }
              return jsonRes({ ok: true, result: {} });
            },
          });

          try {
            const mount = await getSettingsMount();
            const anchor = env.doc.createElement("button");
            anchor.id = "btn-settings";
            env.body.append(anchor);
            const inst = mount({
              docId: `win-${h.mode}-${h.startTotal}`,
              me: () => "ada",
              query: "",
              anchor: anchor as unknown as HTMLElement,
              onToggle: () => {},
            });
            const pop = env.doc.getElementById("doc-settings")!;
            const q = (id: string) => pop.querySelector(`#${id}`)!;
            const listed = () =>
              q("ds-list")
                .querySelectorAll("li[data-n]")
                .map((li) => Number(li.dataset.n));
            const refreshViaEvent = async () => {
              inst.event("versions");
              await env.clock.advance(150);
            };
            const expectedContig = (from: number, count: number) => Array.from({ length: Math.min(from, count) }, (_, i) => from - i);
            await flush();

            if (h.mode == "normal") {
              check(listed().join(",") == expectedContig(total, RECENT).join(","), `init normal: ${listed().length}`);
              check(
                refreshLimitsSeen.every((l) => l === undefined),
                "unexpanded refresh sent limit"
              );
              for (let i = 0; i < h.refreshesBefore; i++) {
                total++;
                headDesc = `Change ${total}`;
                if (i % 4 == 3) {
                  await env.clock.advance(2100);
                  anchor.dispatch("pointerenter");
                  await flush();
                } else {
                  await refreshViaEvent();
                }
                const got = listed();
                check(got.length == RECENT, `refresh #${i + 1} grew list to ${got.length}`);
                check(got.join(",") == expectedContig(total, RECENT).join(","), `refresh #${i + 1} range mismatch`);
                check(q("ds-foot-text").textContent == `The latest ${RECENT} of ${total}.`, `refresh #${i + 1} footText`);
              }
              check(
                refreshLimitsSeen.every((l) => l === undefined),
                "refreshes before older sent limit"
              );
              inst.toggle(true);
              let presses = 0;
              for (let p = 1; p <= h.olderPresses; p++) {
                if (q("ds-foot").hidden) break;
                q("ds-older").click();
                await flush();
                presses++;
                const want = Math.min(total, RECENT * (1 + presses));
                const got = listed();
                check(got.length == want, `older press ${p}: got ${got.length}, want ${want}`);
                check(got.join(",") == expectedContig(total, want).join(","), `older press ${p} range`);
              }
              const wantExpanded = Math.min(total, RECENT * (1 + presses));
              // Same-total refresh and unchanged ls("tree") must NOT collapse expanded older pages!
              headDesc = `Described ${total}`;
              await refreshViaEvent();
              check(listed().length == wantExpanded, `same-total refresh collapsed to ${listed().length}`);
              check(refreshLimitsSeen.at(-1) == RECENT * (1 + presses), `expanded refresh limit=${refreshLimitsSeen.at(-1)}`);
              inst.event("tree");
              await env.clock.advance(150);
              check(listed().length == wantExpanded, `tree ls collapsed to ${listed().length}`);
              // Two consecutive refreshes where server returns only RECENT (ignoreLimit) still preserve olderPages across both!
              ignoreLimit = true;
              for (let i = 0; i < 2; i++) {
                total++;
                headDesc = `Contig ${total}`;
                await refreshViaEvent();
                const want = Math.min(total, RECENT * (1 + presses));
                check(listed().length == want, `ignoreLimit refresh #${i + 1}: got ${listed().length}, want ${want}`);
                check(listed().join(",") == expectedContig(total, want).join(","), `ignoreLimit refresh #${i + 1} range`);
              }
              ignoreLimit = false;
              // Subsequent refreshes after Show older versions must keep count bounded at RECENT * (1 + presses)
              for (let i = 0; i < h.refreshesAfter; i++) {
                total++;
                headDesc = `Fresh ${total}`;
                await refreshViaEvent();
                const want = Math.min(total, RECENT * (1 + presses));
                const got = listed();
                check(got.length == want, `post-older refresh #${i + 1}: got ${got.length}, want ${want}`);
                check(got.join(",") == expectedContig(total, want).join(","), `post-older refresh #${i + 1} range`);
                check(q("ds-list").querySelector("li[data-n] .ds-desc")!.textContent == `Fresh ${total}`, "fresh head desc");
              }
              if (bad.length == 0) observe("reach", "win:normal");
            } else if (h.mode == "apart") {
              const pub = pubVersion!;
              const aroundExpected = range(pub + 2, 5).map((v) => v.n);
              const initExpected = [...expectedContig(total, 5), ...aroundExpected];
              check(listed().join(",") == initExpected.join(","), `init apart: ${listed().join(",")}`);
              const callsAfterInit = aroundCalls;
              for (let i = 0; i < h.refreshesBefore; i++) {
                total++;
                headDesc = `Change ${total}`;
                await refreshViaEvent();
                const exp = [...expectedContig(total, 5), ...aroundExpected];
                check(listed().join(",") == exp.join(","), `apart refresh #${i + 1}: ${listed().length}`);
                check(q("ds-list").querySelectorAll(".ds-gap").length == 1, `apart gap #${i + 1}`);
                // The gap says how many versions it stands for, and the footer how many of all are shown.
                const between = total - 4 - (pub + 2) - 1;
                check(q("ds-list").querySelector(".ds-gap")!.textContent == `… ${between} more`, `apart gap #${i + 1} count`);
                check(q("ds-foot-text").textContent == `${exp.length} of ${total}.`, `apart footer #${i + 1}`);
              }
              check(aroundCalls == callsAfterInit, `loadAround re-fetched ${aroundCalls - callsAfterInit} extra times`);
              check(
                refreshLimitsSeen.every((l) => l === undefined),
                "apart refresh sent limit"
              );
              // Show older versions below the apart window
              inst.toggle(true);
              const oldestBefore = aroundExpected.at(-1)!;
              let belowExpected: number[] = [];
              if (oldestBefore > 1) {
                q("ds-older").click();
                await flush();
                belowExpected = range(oldestBefore - 1, RECENT).map((v) => v.n);
                check(
                  listed().join(",") == [...expectedContig(total, 5), ...aroundExpected, ...belowExpected].join(","),
                  `apart older: ${listed().join(",")}`
                );
              }
              // Unchanged tree event preserves apart + older!
              inst.event("tree");
              await env.clock.advance(150);
              check(
                listed().join(",") == [...expectedContig(total, 5), ...aroundExpected, ...belowExpected].join(","),
                "tree ls broke apart older"
              );
              for (let i = 0; i < h.refreshesAfter; i++) {
                total++;
                headDesc = `Change ${total}`;
                await refreshViaEvent();
                const exp = [...expectedContig(total, 5), ...aroundExpected, ...belowExpected];
                check(listed().join(",") == exp.join(","), `apart post-older refresh #${i + 1}`);
              }
              check(
                refreshLimitsSeen.every((l) => l === undefined),
                "apart post-older refresh sent limit"
              );
              // Publish latest: gap disappears and no silent hole remains
              pubVersion = total;
              inst.event("publishing");
              await env.clock.advance(150);
              check(q("ds-list").querySelectorAll(".ds-gap").length == 0, "gap remained after publish");
              check(listed().join(",") == expectedContig(total, RECENT).join(","), `post-publish range: ${listed().join(",")}`);
              if (bad.length == 0) observe("reach", "win:apart");
            } else if (h.mode == "jump") {
              // pubVersion starts inside latest 10 (total - 8); advancing by 1 makes pub == oldestRecent (still NOT apart!)
              const pub = pubVersion!;
              total += 1;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(q("ds-list").querySelectorAll(".ds-gap").length == 0, "pub == oldestRecent should not be apart");
              // Advancing by 1 more ages pubVersion past latest 10 -> apart activates; pub+2 overlaps latest!
              total += 1;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              const aroundExp = range(pub + 2, 5).map((v) => v.n);
              check(q("ds-list").querySelectorAll(".ds-gap").length == 1, "aged-out pub should become apart");
              check(listed().join(",") == [...expectedContig(total, 5), ...aroundExp].join(","), `aged-out apart: ${listed().join(",")}`);
              // Refreshing overlapping pub+2 description updates the row inside around!
              customDesc.set(pub + 2, "Refreshed overlap");
              await refreshViaEvent();
              const overlapDesc = q("ds-list").querySelector(`li[data-n="${pub + 2}"] .ds-desc`)?.textContent;
              check(overlapDesc == "Refreshed overlap", `overlap around desc=${overlapDesc}`);
              // Unpublish -> back to normal latest 10 (no apart window during jump checks)
              pubVersion = null;
              inst.event("publishing");
              await env.clock.advance(150);
              check(listed().join(",") == expectedContig(total, RECENT).join(","), "back to latest 10");
              // Optimistic restore (before follow-up loadVersions resolves) keeps list at RECENT and bumps total!
              inst.toggle(true);
              let releasedPostRestore = false;
              holdVersions = () => {
                releasedPostRestore = true;
              };
              const beforeTotal = total;
              q("ds-list")
                .querySelector(`[data-restore="v${total - 1}"]`)!
                .click();
              await flush(8);
              check(listed().length == RECENT, `optimistic restore grew list to ${listed().length}`);
              check(listed()[0] == beforeTotal + 1, `optimistic restore head=${listed()[0]}`);
              check(q("ds-total").textContent == `${beforeTotal + 1} in all`, `optimistic restore total=${q("ds-total").textContent}`);
              (holdVersions as () => void)();
              holdVersions = null;
              await flush();
              check(releasedPostRestore, "post-restore loadVersions ran");
              // Hold loadOlder while a concurrent refresh pushes oldest off latest -> bridge avoids hole!
              let releaseOlder = false;
              holdOlder = () => {
                releaseOlder = true;
              };
              q("ds-older").click();
              await flush(4);
              total++;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              (holdOlder as () => void)();
              holdOlder = null;
              await flush();
              check(releaseOlder, "loadOlder was held");
              check(listed().join(",") == expectedContig(total, 2 * RECENT).join(","), `concurrent race bridge: ${listed().join(",")}`);
              // Large jump (+25) when server respects limit -> stays 2 * RECENT contiguous!
              total += 25;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(listed().join(",") == expectedContig(total, 2 * RECENT).join(","), `jump with limit: ${listed().join(",")}`);
              // Large jump (+25) when a mock/server returns only RECENT -> drops disconnected tail (no silent hole!) and Show older works after
              ignoreLimit = true;
              total += 25;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(listed().join(",") == expectedContig(total, RECENT).join(","), `jump without limit drops hole: ${listed().join(",")}`);
              q("ds-older").click();
              await flush();
              check(listed().join(",") == expectedContig(total, 2 * RECENT).join(","), `older after hole drop: ${listed().join(",")}`);
              if (bad.length == 0) observe("reach", "win:jump");
            } else {
              // scroll-focus: simulate real browser resetting scrollTop to 0 whenever list children are replaced!
              // First, while closed, a refresh must NOT steal focus from anchor or touch scrollTop.
              anchor.focus();
              total++;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(env.doc.activeElement === anchor, `closed refresh stole focus to ${env.doc.activeElement?.id}`);

              inst.toggle(true);
              const listEl = q("ds-list");
              const origReplace = listEl.replaceChildren.bind(listEl);
              listEl.replaceChildren = (...nodes) => {
                pop.scrollTop = 0;
                origReplace(...nodes);
              };
              const focusOpts: Array<unknown> = [];
              const origPopFocus = pop.focus.bind(pop);
              pop.focus = ((opts?: unknown) => {
                focusOpts.push(opts);
                origPopFocus();
              }) as typeof pop.focus;
              const origOlderFocus = q("ds-older").focus.bind(q("ds-older"));
              q("ds-older").focus = ((opts?: unknown) => {
                focusOpts.push(opts);
                origOlderFocus();
              }) as typeof pop.focus;

              pop.scrollTop = 240;
              // 0. While pop (not a restore button) has focus, a refresh must keep focus on pop and NOT steal it to olderBtn/list!
              pop.focus();
              total++;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(env.doc.activeElement === pop, `refresh stole focus from pop to ${env.doc.activeElement?.id}`);
              check(pop.scrollTop == 240, `pop-focused refresh scrollTop=${pop.scrollTop}`);
              // While olderBtn has focus and older versions remain, a refresh keeps focus on olderBtn (does not jump to pop)!
              q("ds-older").focus();
              total++;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(env.doc.activeElement === q("ds-older"), `refresh stole focus from olderBtn to ${env.doc.activeElement?.id}`);

              const keepTarget = `v${total - 2}`;
              const btnBefore = listEl.querySelector(`[data-restore="${keepTarget}"]`)!;
              btnBefore.focus();
              // 1. Refresh with identical data -> skips innerHTML rewrite (same DOM button node!), keeps scrollTop & focus
              await refreshViaEvent();
              check(listEl.querySelector(`[data-restore="${keepTarget}"]`) === btnBefore, "unchanged refresh rewrote DOM");
              check(pop.scrollTop == 240, `noop refresh scrollTop=${pop.scrollTop}`);
              check(env.doc.activeElement === btnBefore, "noop refresh lost focus");
              // 2. Refresh with new version -> redraws list, restores scrollTop=240, preserves focus on same data-restore id
              total++;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(pop.scrollTop == 240, `new-version refresh scrollTop=${pop.scrollTop}`);
              check(env.doc.activeElement?.getAttribute("data-restore") == keepTarget, "refresh lost focused restore id");
              // 3. Focus oldest visible row's Restore button, then push it off the bottom of RECENT -> focus stays on bottom restore button in list!
              const oldestVisible = listed().at(-1)!;
              listEl.querySelector(`[data-restore="v${oldestVisible}"]`)!.focus();
              total++;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(pop.scrollTop == 240, `aged-off refresh scrollTop=${pop.scrollTop}`);
              check(
                env.doc.activeElement?.getAttribute("data-restore") == `v${oldestVisible + 1}`,
                `aged-off fallback focus=${env.doc.activeElement?.getAttribute("data-restore")}`
              );
              // 3b. Expand older versions, focus the deepest row, then shrink list (total resets smaller) -> clamps index to buttons.length - 1!
              q("ds-older").click();
              await flush();
              const deepBtns = listEl.querySelectorAll("[data-restore]");
              deepBtns.at(-1)!.focus();
              const prevTotal = total;
              total = 3;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              check(
                env.doc.activeElement?.getAttribute("data-restore") == `v${listed().at(-1)}`,
                `shrunk clamp focus=${env.doc.activeElement?.getAttribute("data-restore")}`
              );
              total = prevTotal;
              headDesc = `Change ${total}`;
              await refreshViaEvent();
              // 4. Focus a restore button, then lose edit rights while older versions exist -> focus falls back to olderBtn with preventScroll!
              focusOpts.length = 0;
              listEl.querySelector("[data-restore]")!.focus();
              canEdit = false;
              await refreshViaEvent();
              check(env.doc.activeElement === q("ds-older"), `readonly older fallback focus=${env.doc.activeElement?.id}`);
              check((focusOpts.at(-1) as { preventScroll?: boolean } | undefined)?.preventScroll === true, "older fallback preventScroll");
              canEdit = true;
              await refreshViaEvent();
              // 5. Focus #ds-older and load down to v1 (bounded loop!) so foot hides -> focus stays on popover dialog with preventScroll
              for (let g = 0; g < 10 && listed().at(-1)! > 1; g++) {
                q("ds-older").focus();
                q("ds-older").click();
                await flush();
              }
              check(q("ds-foot").hidden === true, "foot hidden at v1");
              check(env.doc.activeElement === pop, `hidden olderBtn focus=${env.doc.activeElement?.id}`);
              check((focusOpts.at(-1) as { preventScroll?: boolean } | undefined)?.preventScroll === true, "hidden olderBtn preventScroll");
              check(pop.scrollTop == 240, `hidden olderBtn scrollTop=${pop.scrollTop}`);
              // 6. Focus a restore button when no older versions remain, then become read-only -> focus falls back to pop!
              listEl.querySelector("[data-restore]")!.focus();
              canEdit = false;
              await refreshViaEvent();
              check(env.doc.activeElement === pop, `readonly no-older fallback focus=${env.doc.activeElement?.id}`);
              canEdit = true;
              await refreshViaEvent();
              // 7. Revocation while focused on a restore button moves focus cleanly to pop with preventScroll
              focusOpts.length = 0;
              listEl.querySelector("[data-restore]")!.focus();
              revokeVersions = true;
              await refreshViaEvent();
              check(env.doc.activeElement === pop, `revoked focus=${env.doc.activeElement?.id}`);
              check((focusOpts.at(-1) as { preventScroll?: boolean } | undefined)?.preventScroll === true, "revoked preventScroll");
              // 8. Revocation while closed must NOT steal focus to pop!
              inst.toggle(false);
              anchor.focus();
              await refreshViaEvent();
              check(env.doc.activeElement === anchor, `closed revocation stole focus to ${env.doc.activeElement?.id}`);
              if (bad.length == 0) observe("reach", "win:scroll-focus");
            }
            inst.toggle(false);
            return bad.length == 0 ? { ok: true } : { ok: false, bad };
          } finally {
            env.restore();
          }
        });
        observe("window", result);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const at = (checkpoint: string) => trace.find((o) => o.checkpoint == checkpoint)?.value ?? null;
    return (
      differs("client-pages-settings-versions-bounded-window", "viewer", at("viewer"), expected.viewer) ??
      differs("client-pages-settings-versions-bounded-window", "window", at("window"), expected.window) ??
      pass
    );
  },
  calibrations: [
    {
      name: "unbounded-refresh-growth-caught",
      law: "client-pages-settings-versions-bounded-window",
      history: "busy-doc-2433-refreshes-stay-at-recent",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "window" ? { ...o, value: { ok: false, bad: ["grew"] } } : o)),
    },
    {
      // A panel that sent the switch together with the model, where the toy sends each change alone.
      name: "viewer-change-sent-with-another-caught",
      law: "client-pages-settings-versions-bounded-window",
      history: "viewer-settings-send-one-change-and-show-the-answer",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "viewer"
            ? {
                ...o,
                value: (o.value as ViewerRow[]).map((r) =>
                  r.sent ? { ...r, sent: { ...r.sent, body: { ...r.sent.body, llm_api_model: "haiku" } } } : r
                ),
              }
            : o
        ),
    },
  ],
});
