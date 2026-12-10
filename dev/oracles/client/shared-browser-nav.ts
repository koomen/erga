// Oracles for shared/browser navigation, shortcuts, find bar, link targets, live scoping, look, timescale, and page problems:
//   - shared/browser/app-keys.ts
//   - shared/browser/timescale.ts
//   - shared/browser/look.ts
//   - shared/browser/find.ts
//   - shared/browser/link-target.ts
//   - shared/browser/live-scope.ts
//   - shared/browser/page-problems.ts

import { Arbitrary, Schema } from "effect";
import type { Place } from "../../../contracts/page/reader.ts";
import { followMod, isAppShortcut, type Keys } from "../../../shared/browser/app-keys.ts";
import {
  FIND_MAX,
  FIND_SELECTION_MAX,
  findAnnouncement,
  findCounter,
  findOccurrences,
  findStep,
  INITIAL_FIND,
  isFindKey,
  isFindNextKey,
  normalizeSelection,
  type FindEffect,
  type FindEvent,
  type FindState,
} from "../../../shared/browser/find.ts";
import { editClick, linkTarget, placeOf, publicHref, type EditClick, type LinkTarget } from "../../../shared/browser/link-target.ts";
import {
  diffDigests,
  extractDocPath,
  isPageDoc,
  isStaticResourceInitiator,
  normalizePagePath,
  parseSrcset,
  scopeViewPaths,
  usedChangedPaths,
} from "../../../shared/browser/live-scope.ts";
import { APPEAR, CARD, KEPT, LOOK, NOTE, noteOnPage } from "../../../shared/browser/look.ts";
import { docRelativePath, normalizePageProblem } from "../../../shared/browser/page-problems.ts";
import { ms } from "../../../shared/browser/timescale.ts";
import { TOP_ROOM } from "../../../shared/browser/top-room.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ============================================================================
// Oracle 1: App Keys, Look & Timescale (`app-keys.ts`, `look.ts`, `timescale.ts`)
// ============================================================================

const KeyCaseSchema = Schema.Struct({
  key: Schema.Literals(["Escape", "=", "+", "-", "_", "0", "p", "P", "j", "J", "k", "/", "?", "s", "S", "a"]),
  metaKey: Schema.Boolean,
  ctrlKey: Schema.Boolean,
  shiftKey: Schema.Boolean,
  altKey: Schema.Boolean,
  mac: Schema.Boolean,
});
type KeyCase = typeof KeyCaseSchema.Type;

function modelFollowMod(c: KeyCase): boolean {
  return (c.mac ? c.metaKey : c.ctrlKey) && !c.altKey;
}

function modelIsAppShortcut(c: KeyCase): boolean {
  const mod = c.mac ? c.metaKey : c.ctrlKey;
  const k = c.key.toLowerCase();
  if (c.key === "Escape") return true;
  if (!mod) return false;
  if (!c.altKey && ["=", "+", "-", "_", "0"].includes(c.key)) return true;
  if (c.shiftKey) return k === "p";
  return k === "j" || k === "k" || k === "/" || k === "?" || k === "s";
}

defineOracle({
  id: "shared.browser.keys-look-timescale",
  owns: ["shared/browser/app-keys.ts", "shared/browser/look.ts", "shared/browser/timescale.ts"],
  law: {
    id: "SHARED.BROWSER_KEYS_LOOK_TIMESCALE",
    statement:
      "followMod/isAppShortcut honor Mac vs non-Mac modifiers, Escape, zoom keys, Shift+P, and navigation shortcuts; ms scales durations by __ergaTimescale (default 1); noteOnPage mounts an open-shadow <erga-note> using LOOK/CARD/NOTE/TOP_ROOM and removes it on dispose.",
    authority: "shared/browser/app-keys.ts & shared/browser/look.ts & shared/browser/timescale.ts",
  },
  arbitrary: Arbitrary.schema(KeyCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      {
        name: "mac-zoom-and-shortcut",
        enters: ["shortcut-true", "follow-true"],
        history: { key: "+", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, mac: true },
      },
      {
        name: "non-mac-shift-p",
        enters: ["shortcut-true", "follow-true"],
        history: { key: "P", metaKey: false, ctrlKey: true, shiftKey: true, altKey: false, mac: false },
      },
      {
        name: "alt-blocks-zoom-and-follow",
        enters: ["shortcut-false", "follow-false"],
        history: { key: "=", metaKey: true, ctrlKey: false, shiftKey: false, altKey: true, mac: true },
      },
      {
        name: "mac-cmd-k",
        enters: ["shortcut-true", "follow-true"],
        history: { key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, mac: true },
      },
      {
        name: "mac-zoom-minus",
        enters: ["shortcut-true", "follow-true"],
        history: { key: "-", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, mac: true },
      },
    ],
  },
  states: ["shortcut-true", "shortcut-false", "follow-true", "follow-false"],
  reached(c: KeyCase) {
    const r = new Set<string>();
    r.add(modelIsAppShortcut(c) ? "shortcut-true" : "shortcut-false");
    r.add(modelFollowMod(c) ? "follow-true" : "follow-false");
    return r;
  },
  model(c: KeyCase) {
    return {
      follow: modelFollowMod(c),
      shortcut: modelIsAppShortcut(c),
      timescale: { defaultVal: 250, scaledVal: 25, restoredVal: 250 },
      look: {
        hasLookCss: true,
        hasCardNoteAppear: true,
        keptCount: 17,
        noteMounted: {
          tag: "erga-note",
          shadowMode: "open",
          hasTopRoom: true,
          hasLookAndCard: true,
          text: "Locked for source edits",
          appendedCount: 1,
          removedCount: 1,
        },
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: KeyCase, observe) {
        const g = globalThis as { __ergaTimescale?: number };
        const prevScale = g.__ergaTimescale;
        let timescale: { defaultVal: number; scaledVal: number; restoredVal: number };
        try {
          delete g.__ergaTimescale;
          const defaultVal = ms(250);
          g.__ergaTimescale = 0.1;
          const scaledVal = ms(250);
          delete g.__ergaTimescale;
          const restoredVal = ms(250);
          timescale = { defaultVal, scaledVal, restoredVal };
        } finally {
          if (prevScale === undefined) delete g.__ergaTimescale;
          else g.__ergaTimescale = prevScale;
        }

        // Minimal fake DOM host for noteOnPage
        let shadowHtml = "";
        let shadowMode = "";
        const noteEl = { textContent: "" };
        let appendedCount = 0;
        let removedCount = 0;
        let createdTag = "";
        const fakeWin = {
          document: {
            createElement(tag: string) {
              createdTag = tag;
              return {
                attachShadow(opts: { mode: string }) {
                  shadowMode = opts.mode;
                  return {
                    set innerHTML(v: string) {
                      shadowHtml = v;
                    },
                    get innerHTML() {
                      return shadowHtml;
                    },
                    querySelector(sel: string) {
                      return sel === ".note" ? noteEl : null;
                    },
                  };
                },
                remove() {
                  removedCount++;
                },
              };
            },
            documentElement: {
              append(_node: unknown) {
                appendedCount++;
              },
            },
          },
        } as unknown as Window;
        const dispose = noteOnPage(fakeWin, "Locked for source edits");
        dispose();

        observe("keysLook", {
          follow: followMod(c, c.mac),
          shortcut: isAppShortcut(c, c.mac),
          timescale,
          look: {
            hasLookCss: LOOK.includes("--bg: #ffffff") && LOOK.includes(".c.dark"),
            hasCardNoteAppear: CARD.includes(".card") && NOTE.includes(".note") && APPEAR.includes("@keyframes appear"),
            keptCount: KEPT.length,
            noteMounted: {
              tag: createdTag,
              shadowMode,
              hasTopRoom: shadowHtml.includes(`top: ${TOP_ROOM + 8}px`),
              hasLookAndCard: shadowHtml.includes(LOOK) && shadowHtml.includes(CARD) && shadowHtml.includes(NOTE),
              text: noteEl.textContent,
              appendedCount,
              removedCount,
            },
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.BROWSER_KEYS_LOOK_TIMESCALE", "keysLook", obsOf(trace, "keysLook"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-broken-timescale",
      law: "SHARED.BROWSER_KEYS_LOOK_TIMESCALE",
      history: "mac-zoom-and-shortcut",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "keysLook"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  timescale: { defaultVal: 250, scaledVal: 250, restoredVal: 250 },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Document Find State Machine & Matcher (`shared/browser/find.ts`)
// ============================================================================

function modelNormalizeSelection(raw: string | undefined): string {
  if (!raw) return "";
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > FIND_SELECTION_MAX) return "";
  return clean;
}

function modelFindStep(state: FindState, event: FindEvent): { readonly state: FindState; readonly effects: readonly FindEffect[] } {
  switch (event.type) {
    case "open": {
      const picked = modelNormalizeSelection(event.selection);
      const query = picked || state.query;
      const reset = Boolean(picked && picked !== state.query);
      return {
        state: { open: true, query, total: reset ? 0 : state.total, index: reset ? -1 : state.index },
        effects: [{ do: "focus-input" }, { do: "search", query, index: 0 }],
      };
    }
    case "query": {
      if (!state.open) return { state, effects: [] };
      const q = event.query || "";
      return {
        state: { ...state, query: q, total: 0, index: -1 },
        effects: [{ do: "search", query: q, index: 0 }],
      };
    }
    case "step": {
      if (!state.open || !state.query || state.total <= 0) return { state, effects: [] };
      const base = state.index >= 0 && state.index < state.total ? state.index : 0;
      const index = (base + event.dir + state.total) % state.total;
      return { state: { ...state, index }, effects: [{ do: "step", dir: event.dir }] };
    }
    case "matches": {
      if (!state.open || event.query !== state.query) return { state, effects: [] };
      const total = Math.max(0, Math.floor(event.total));
      const index = total > 0 ? Math.min(Math.max(0, Math.floor(event.index)), total - 1) : -1;
      return { state: { ...state, total, index }, effects: [] };
    }
    case "close": {
      if (!state.open) return { state, effects: [] };
      const effects: FindEffect[] = event.returnFocus ? [{ do: "clear" }, { do: "focus-doc" }] : [{ do: "clear" }];
      return { state: { ...state, open: false, total: 0, index: -1 }, effects };
    }
    case "frame-loaded": {
      if (!state.open || !state.query) return { state, effects: [] };
      return {
        state: { ...state, total: 0, index: -1 },
        effects: [{ do: "search", query: state.query, index: 0 }],
      };
    }
  }
}

const FindEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("open"), selection: Schema.Literals(["", "  foo\nbar  ", "baz"]) }),
  Schema.Struct({ type: Schema.Literal("query"), query: Schema.Literals(["", "foo bar", "baz"]) }),
  Schema.Struct({ type: Schema.Literal("step"), dir: Schema.Literals([1, -1]) }),
  Schema.Struct({
    type: Schema.Literal("matches"),
    query: Schema.Literals(["foo bar", "baz", "stale"]),
    total: Schema.Literals([-2, 0, 1, 3]),
    index: Schema.Literals([-1, 0, 2, 9]),
  }),
  Schema.Struct({ type: Schema.Literal("close"), returnFocus: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("frame-loaded") }),
]);

const FindHistorySchema = Schema.Struct({
  events: Schema.Array(FindEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(18)),
});
type FindHistory = typeof FindHistorySchema.Type;

defineOracle({
  id: "shared.browser.find-machine",
  owns: ["shared/browser/find.ts"],
  law: {
    id: "SHARED.BROWSER_FIND_MACHINE_AND_HELPERS",
    statement:
      "findStep matches the document-only find state machine across open/query/step/matches/close/frame-loaded; normalizeSelection caps at 200 chars; keyboard predicates, counters, announcements, and case-insensitive non-overlapping findOccurrences obey all boundary conditions.",
    authority: "shared/browser/find.ts",
  },
  arbitrary: Arbitrary.schema(FindHistorySchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "full-find-lifecycle",
        enters: ["opened", "matched", "stepped", "reloaded", "closed"],
        history: {
          events: [
            { type: "close", returnFocus: true },
            { type: "query", query: "baz" },
            { type: "open", selection: "  foo\nbar  " },
            { type: "matches", query: "stale", total: 3, index: 0 },
            { type: "matches", query: "foo bar", total: 3, index: 0 },
            { type: "step", dir: -1 },
            { type: "step", dir: 1 },
            { type: "open", selection: "  foo\nbar  " },
            { type: "open", selection: "baz" },
            { type: "frame-loaded" },
            { type: "query", query: "" },
            { type: "frame-loaded" },
            { type: "close", returnFocus: true },
          ],
        },
      },
    ],
  },
  states: ["opened", "matched", "stepped", "reloaded", "closed"],
  reached(plan: FindHistory) {
    const r = new Set<string>();
    let s: FindState = INITIAL_FIND;
    for (const ev of plan.events) {
      const next = modelFindStep(s, ev);
      if (ev.type === "open") r.add("opened");
      if (ev.type === "matches" && next.state.total > 0) r.add("matched");
      if (ev.type === "step" && next.effects.length > 0) r.add("stepped");
      if (ev.type === "frame-loaded" && next.effects.length > 0) r.add("reloaded");
      if (ev.type === "close" && s.open) r.add("closed");
      s = next.state;
    }
    return r;
  },
  model(plan: FindHistory) {
    let s: FindState = INITIAL_FIND;
    const trace: Array<{ readonly state: FindState; readonly effects: readonly FindEffect[] }> = [];
    for (const ev of plan.events) {
      const next = modelFindStep(s, ev);
      s = next.state;
      trace.push(next);
    }
    return {
      constants: { max: 5000, selMax: 200, init: { open: false, query: "", total: 0, index: -1 } },
      trace,
      helpers: {
        selUndef: "",
        selBlank: "",
        sel200Ok: true,
        sel201Dropped: "",
        stepOutOfBoundsIndex: 1,
        closeNoFocus: [{ do: "clear" }],
        findKeyMac: true,
        findKeyWin: true,
        findKeyShiftBlocked: false,
        findKeyAltBlocked: false,
        findKeyWrongKey: false,
        nextKeyFwd: 1,
        nextKeyBack: -1,
        nextKeyAlt: 0,
        nextKeyNoMod: 0,
        nextKeyWrong: 0,
        counterEmpty: "",
        counterZero: "0 of 0",
        counterNegIdx: "0 of 3",
        counterValid: "2 of 5",
        announceEmpty: "",
        announceZero: "No matches",
        announceOne: "1 of 1 match",
        announceMany: "2 of 4 matches",
        announceBadIdx: "1 of 3 matches",
        occEmpty: [],
        occZeroLimit: [],
        occNonOverlap: [
          { start: 0, end: 2 },
          { start: 2, end: 4 },
        ],
        occCapped: [{ start: 0, end: 1 }],
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan: FindHistory, observe) {
        let s: FindState = INITIAL_FIND;
        const trace: Array<{ readonly state: FindState; readonly effects: readonly FindEffect[] }> = [];
        for (const ev of plan.events) {
          const next = findStep(s, ev);
          s = next.state;
          trace.push(next);
        }
        const k = (p: Partial<Keys>): Keys => ({ key: "f", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...p });
        const stepBad = findStep({ open: true, query: "x", total: 3, index: 99 }, { type: "step", dir: 1 });
        const closeNoFocus = findStep({ open: true, query: "x", total: 1, index: 0 }, { type: "close", returnFocus: false });
        const s200 = "a".repeat(200);
        const s201 = "a".repeat(201);

        observe("find", {
          constants: { max: FIND_MAX, selMax: FIND_SELECTION_MAX, init: INITIAL_FIND },
          trace,
          helpers: {
            selUndef: normalizeSelection(undefined),
            selBlank: normalizeSelection("   \n\t "),
            sel200Ok: normalizeSelection(s200) === s200,
            sel201Dropped: normalizeSelection(s201),
            stepOutOfBoundsIndex: stepBad.state.index,
            closeNoFocus: closeNoFocus.effects,
            findKeyMac: isFindKey(k({ key: "F", metaKey: true }), true),
            findKeyWin: isFindKey(k({ key: "f", ctrlKey: true }), false),
            findKeyShiftBlocked: isFindKey(k({ key: "f", metaKey: true, shiftKey: true }), true),
            findKeyAltBlocked: isFindKey(k({ key: "f", metaKey: true, altKey: true }), true),
            findKeyWrongKey: isFindKey(k({ key: "g", metaKey: true }), true),
            nextKeyFwd: isFindNextKey(k({ key: "g", metaKey: true }), true),
            nextKeyBack: isFindNextKey(k({ key: "G", ctrlKey: true, shiftKey: true }), false),
            nextKeyAlt: isFindNextKey(k({ key: "g", metaKey: true, altKey: true }), true),
            nextKeyNoMod: isFindNextKey(k({ key: "g" }), true),
            nextKeyWrong: isFindNextKey(k({ key: "f", metaKey: true }), true),
            counterEmpty: findCounter("", 3, 0),
            counterZero: findCounter("q", 0, -1),
            counterNegIdx: findCounter("q", 3, -1),
            counterValid: findCounter("q", 5, 1),
            announceEmpty: findAnnouncement("", 2, 0),
            announceZero: findAnnouncement("q", 0, -1),
            announceOne: findAnnouncement("q", 1, 0),
            announceMany: findAnnouncement("q", 4, 1),
            announceBadIdx: findAnnouncement("q", 3, -1),
            occEmpty: findOccurrences("abc", ""),
            occZeroLimit: findOccurrences("abc", "a", 0),
            occNonOverlap: findOccurrences("AaAaA", "aa"),
            occCapped: findOccurrences("aaa", "a", 1),
          },
        });
      },
    },
  ],
  check(_p, trace, expected) {
    return differs("SHARED.BROWSER_FIND_MACHINE_AND_HELPERS", "find", obsOf(trace, "find"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-overlapping-find-occurrences",
      law: "SHARED.BROWSER_FIND_MACHINE_AND_HELPERS",
      history: "full-find-lifecycle",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "find"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  helpers: { ...((o.value as Record<string, unknown>).helpers as Record<string, unknown>), occNonOverlap: [] },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 3: Link Targets, Live Scope & Page Problems (`link-target.ts`, `live-scope.ts`, `page-problems.ts`)
// ============================================================================

const EditClickCaseSchema = Schema.Struct({
  kind: Schema.Literals(["page", "file", "erga", "out", "none"]),
  mod: Schema.Boolean,
  shift: Schema.Boolean,
  aux: Schema.Boolean,
  text: Schema.Boolean,
  target: Schema.Literals(["", "_blank", "_self", "_top", "_parent", "custom"]),
  own: Schema.Boolean,
  mailto: Schema.Boolean,
});
type EditClickCase = typeof EditClickCaseSchema.Type;

function makeTarget(kind: EditClickCase["kind"]): LinkTarget {
  if (kind === "page")
    return { kind: "page", path: "about", frame: "https://pages.example.com/tok/about", public: "https://app.example.com/alice/doc/about" };
  if (kind === "file") return { kind: "file" };
  if (kind === "erga") return { kind: "erga", url: "https://app.example.com/documents" };
  if (kind === "out") return { kind: "out", url: "https://other.example.com/" };
  return { kind: "none" };
}

function modelEditClick(c: EditClickCase): "page" | "here" | "tab" | "file" | "stay" | null {
  if (c.text && !c.mod && !c.aux) return null;
  if (c.kind === "file" || c.kind === "none") return c.text ? (c.kind === "file" || c.mailto ? "file" : "stay") : null;
  const t = c.target;
  const tab = c.aux || (c.mod ? c.shift : c.shift || t === "_blank");
  if (!tab && !c.mod && ((t && t !== "_self" && t !== "_top" && t !== "_parent") || c.own)) return null;
  if (c.kind === "page") return tab ? "tab" : "page";
  return tab || c.kind === "out" || (!c.mod && !t) ? "tab" : "here";
}

defineOracle({
  id: "shared.browser.link-scope-problems",
  owns: ["shared/browser/link-target.ts", "shared/browser/live-scope.ts", "shared/browser/page-problems.ts"],
  law: {
    id: "SHARED.BROWSER_LINK_TARGET_LIVE_SCOPE_PROBLEMS",
    statement:
      "placeOf/linkTarget/editClick/publicHref classify document pages vs files vs Erga vs external URLs and strip private erga-* frame params and document tokens; live-scope functions decide page patching vs CSS restyle vs dataPaths vs reload; normalizePageProblem maps doc-relative paths/stacks and drops opaque/own-script noise.",
    authority: "shared/browser/link-target.ts & shared/browser/live-scope.ts & shared/browser/page-problems.ts",
  },
  arbitrary: Arbitrary.schema(EditClickCaseSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      {
        name: "edit-click-page-in-text",
        enters: ["act-page"],
        history: { kind: "page", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-erga-here",
        enters: ["act-here"],
        history: { kind: "erga", mod: true, shift: false, aux: false, text: false, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-file-and-stay",
        enters: ["act-stay"],
        history: { kind: "none", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-external-tab",
        enters: ["act-tab"],
        history: { kind: "out", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-mailto-file",
        enters: ["act-file"],
        history: { kind: "none", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: true },
      },
      {
        name: "edit-click-plain-text-null",
        enters: ["act-null"],
        history: { kind: "page", mod: false, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-file-in-text",
        enters: ["act-file"],
        history: { kind: "file", mod: true, shift: false, aux: false, text: true, target: "", own: false, mailto: false },
      },
      {
        name: "edit-click-custom-target-null",
        enters: ["act-null"],
        history: { kind: "page", mod: false, shift: false, aux: false, text: false, target: "custom", own: false, mailto: false },
      },
      {
        name: "edit-click-own-hash-null",
        enters: ["act-null"],
        history: { kind: "page", mod: false, shift: false, aux: false, text: false, target: "", own: true, mailto: false },
      },
    ],
  },
  states: ["act-page", "act-here", "act-tab", "act-file", "act-stay", "act-null"],
  reached(c: EditClickCase) {
    const out = modelEditClick(c);
    return new Set([`act-${out ?? "null"}`]);
  },
  model(c: EditClickCase) {
    return {
      editClickOut: modelEditClick(c),
      linkChecks: {
        placeMissingCfg: null,
        placeWrongPrefix: null,
        placeRoot: {
          origin: "https://pages.example.com",
          prefix: "/_d/tok/",
          page: "index.html",
          shell: "https://app.example.com",
          address: "https://app.example.com/alice/doc",
        },
        placeSubpage: "about.html",
        placeFolder: "blog/index.html",
        placeBadPct: "index.html",
        targetMailto: { kind: "none" },
        targetPageWithCleanTail: {
          kind: "page",
          path: "about",
          frame: "https://pages.example.com/_d/tok/about?erga-edit=1&k=2#sec",
          public: "https://app.example.com/alice/doc/about?k=2#sec",
        },
        targetPageNoAddr: {
          kind: "page",
          path: "about",
          frame: "https://pages.example.com/_d/tok/about",
          public: null,
        },
        targetAssetFile: { kind: "file" },
        targetBadPctFile: { kind: "file" },
        targetExternal: { kind: "out", url: "https://other.example.com/x" },
        targetShellHomePage: {
          kind: "page",
          path: "notes.html",
          frame: "https://pages.example.com/_d/tok/notes.html#top",
          public: "https://app.example.com/alice/doc/notes#top",
        },
        targetShellOther: { kind: "erga", url: "https://app.example.com/documents?q=1" },
        targetPagesRootRelativeErga: { kind: "erga", url: "https://app.example.com/settings" },
        hrefEmpty: null,
        hrefBadUrl: null,
        hrefNoPlaceHash: "#top",
        hrefNoPlaceAbs: "https://pages.example.com/_d/tok/about",
        hrefPagePublic: "https://app.example.com/alice/doc/about?k=2#sec",
        hrefPageNoAddrSameHash: "#sec",
        hrefPageNoAddrOther: null,
        hrefFileHidden: null,
        hrefErga: "https://app.example.com/settings",
        hrefOut: "https://other.example.com/z",
        hrefMailto: "mailto:ada@example.com",
        hrefHashNone: "#only",
      },
      scopeChecks: {
        isPageHtml: true,
        isPageMd: true,
        isPageCss: false,
        normNull: "index.html",
        normSlashes: "sub/a.html",
        initFetch: false,
        initXhr: false,
        initBeacon: false,
        initScript: true,
        initNull: true,
        diffNull: null,
        diffChanges: ["added.js", "changed.css", "removed.png"],
        scopeNull: { action: "reload" },
        scopePatch: { action: "patch", assets: ["a.css"] },
        scopeSkipOtherPage: { action: "skip" },
        scopeCheckAssets: { action: "check", paths: ["a.css", "b.js"] },
        extractOk: "sub/my file.css",
        extractWrongOrigin: null,
        extractWrongPrefix: null,
        extractRootEmpty: null,
        extractBadUrl: null,
        srcset: ["a.png", "b.png"],
        usedSkipEmpty: { action: "skip" },
        usedSkipData: { action: "skip", dataPaths: ["data.json"] },
        usedRestyleOnly: { action: "restyle", paths: ["a.css"] },
        usedRestyleWithData: { action: "restyle", paths: ["a.css"], dataPaths: ["data.json"] },
        usedReloadJs: { action: "reload" },
        usedOverflowReload: { action: "reload" },
      },
      problemChecks: {
        relEmpty: "",
        relSrcdoc: "",
        relExternal: "",
        relOutsidePath: "",
        relDecoded: "js/my app.js",
        resLink: {
          kind: "resource",
          path: "styles/main.css",
          line: 0,
          message: 'Failed to load stylesheet "styles/main.css"',
          page: "index.html",
        },
        resScriptExternal: {
          kind: "resource",
          path: "",
          line: 0,
          message: 'Failed to load script "https://cdn.example.com/a.js"',
          page: "index.html",
        },
        resImg: 'Failed to load image "pic.png"',
        resOther: 'Failed to load file "font.woff2"',
        scriptOpaqueDropped: null,
        scriptOpaqueWithFileKept: true,
        scriptResizeDropped: null,
        scriptOwnPrefixDropped: null,
        scriptOwnStackDropped: null,
        scriptFromStack: {
          kind: "script",
          path: "app.js",
          line: 42,
          message: "TypeError: boom",
          page: "index.html",
        },
        scriptFallbackPage: {
          kind: "script",
          path: "about.html",
          line: 0,
          message: "Error: inline",
          page: "about.html",
        },
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: EditClickCase, observe) {
        const editClickOut = editClick(makeTarget(c.kind), c as EditClick);

        const fakeWin = (pathname: string) => ({ location: { origin: "https://pages.example.com", pathname } }) as unknown as Window;
        const cfg = { shell: "https://app.example.com", prefix: "/_d/tok/", address: "https://app.example.com/alice/doc" };
        const placeRoot = placeOf(fakeWin("/_d/tok/"), cfg);
        const placeNoAddr: Place = { ...placeRoot!, address: null };
        const fakeAnchor = (href: string | null, baseURI = "https://pages.example.com/_d/tok/index.html") =>
          ({ getAttribute: (k: string) => (k === "href" ? href : null), ownerDocument: { baseURI } }) as unknown as Element;

        const linkChecks = {
          placeMissingCfg: placeOf(fakeWin("/_d/tok/"), undefined),
          placeWrongPrefix: placeOf(fakeWin("/other/"), cfg),
          placeRoot,
          placeSubpage: placeOf(fakeWin("/_d/tok/about"), cfg)?.page ?? null,
          placeFolder: placeOf(fakeWin("/_d/tok/blog/"), cfg)?.page ?? null,
          placeBadPct: placeOf(fakeWin("/_d/tok/%E0%A4%A"), cfg)?.page ?? null,
          targetMailto: linkTarget(new URL("mailto:ada@example.com"), placeRoot!),
          targetPageWithCleanTail: linkTarget(new URL("https://pages.example.com/_d/tok/about?erga-edit=1&k=2#sec"), placeRoot!),
          targetPageNoAddr: linkTarget(new URL("https://pages.example.com/_d/tok/about"), placeNoAddr),
          targetAssetFile: linkTarget(new URL("https://pages.example.com/_d/tok/img.png"), placeRoot!),
          targetBadPctFile: linkTarget(new URL("https://pages.example.com/_d/tok/%E0%A4%A"), placeRoot!),
          targetExternal: linkTarget(new URL("https://other.example.com/x"), placeRoot!),
          targetShellHomePage: linkTarget(new URL("https://app.example.com/alice/doc/notes.html#top"), placeRoot!),
          targetShellOther: linkTarget(new URL("https://app.example.com/documents?q=1"), placeRoot!),
          targetPagesRootRelativeErga: linkTarget(new URL("https://pages.example.com/settings"), placeRoot!),
          hrefEmpty: publicHref(fakeAnchor("  "), placeRoot),
          hrefBadUrl: publicHref(fakeAnchor("http://[::1"), placeRoot),
          hrefNoPlaceHash: publicHref(fakeAnchor("#top"), null),
          hrefNoPlaceAbs: publicHref(fakeAnchor("about"), null),
          hrefPagePublic: publicHref(fakeAnchor("about?erga-keep=1&k=2#sec"), placeRoot),
          hrefPageNoAddrSameHash: publicHref(fakeAnchor("index.html#sec"), placeNoAddr),
          hrefPageNoAddrOther: publicHref(fakeAnchor("other.html#sec"), placeNoAddr),
          hrefFileHidden: publicHref(fakeAnchor("img.png"), placeRoot),
          hrefErga: publicHref(fakeAnchor("/settings"), placeRoot),
          hrefOut: publicHref(fakeAnchor("https://other.example.com/z"), placeRoot),
          hrefMailto: publicHref(fakeAnchor("mailto:ada@example.com"), placeRoot),
          hrefHashNone: publicHref(fakeAnchor("#only", "about:blank"), placeRoot),
        };

        const scopeChecks = {
          isPageHtml: isPageDoc("sub/index.HTML"),
          isPageMd: isPageDoc("notes.md"),
          isPageCss: isPageDoc("app.css"),
          normNull: normalizePagePath(null),
          normSlashes: normalizePagePath("///sub/a.html"),
          initFetch: isStaticResourceInitiator("fetch"),
          initXhr: isStaticResourceInitiator("XMLHttpRequest"),
          initBeacon: isStaticResourceInitiator("beacon"),
          initScript: isStaticResourceInitiator("script"),
          initNull: isStaticResourceInitiator(null),
          diffNull: diffDigests(null, { a: "1" }),
          diffChanges: diffDigests(
            { same: "1", "changed.css": "1", "removed.png": "1" },
            { same: "1", "added.js": "2", "changed.css": "2" }
          ),
          scopeNull: scopeViewPaths("index.html", null),
          scopePatch: scopeViewPaths("/index.html", ["index.html", "a.css", "other.html"]),
          scopeSkipOtherPage: scopeViewPaths("index.html", ["other.html", "readme.md"]),
          scopeCheckAssets: scopeViewPaths("index.html", ["a.css", "b.js"]),
          extractOk: extractDocPath(
            "sub/my%20file.css",
            "https://pages.example.com",
            "/_d/tok/",
            "https://pages.example.com/_d/tok/index.html"
          ),
          extractWrongOrigin: extractDocPath(
            "https://other.example.com/_d/tok/a.css",
            "https://pages.example.com",
            "/_d/tok/",
            "https://pages.example.com/_d/tok/"
          ),
          extractWrongPrefix: extractDocPath("/other/a.css", "https://pages.example.com", "/_d/tok/", "https://pages.example.com/_d/tok/"),
          extractRootEmpty: extractDocPath("/_d/tok/", "https://pages.example.com", "/_d/tok/", "https://pages.example.com/_d/tok/"),
          extractBadUrl: extractDocPath("http://[::1", "https://pages.example.com", "/_d/tok/", "https://pages.example.com/_d/tok/"),
          srcset: parseSrcset(" a.png 1x, , b.png 2x "),
          usedSkipEmpty: usedChangedPaths(["x.css"], new Set(["a.css"]), false),
          usedSkipData: usedChangedPaths(["data.json"], new Set(["a.css"]), false, new Set(["data.json"])),
          usedRestyleOnly: usedChangedPaths(["a.css"], new Set(["a.css"]), false),
          usedRestyleWithData: usedChangedPaths(["a.css", "data.json"], new Set(["a.css"]), false, new Set(["data.json"])),
          usedReloadJs: usedChangedPaths(["a.css", "app.js"], new Set(["a.css", "app.js"]), false),
          usedOverflowReload: usedChangedPaths(["app.js"], new Set(), true),
        };

        const pagesUrl = "https://pages.example.com/_d/tok/";
        const base = "/_d/tok/";
        const own = "https://pages.example.com/_erga/";
        const problemChecks = {
          relEmpty: docRelativePath("", base, pagesUrl),
          relSrcdoc: docRelativePath("about:srcdoc", base, pagesUrl),
          relExternal: docRelativePath("https://cdn.example.com/a.js", base, pagesUrl),
          relOutsidePath: docRelativePath("https://pages.example.com/other/a.js", base, pagesUrl),
          relDecoded: docRelativePath("js/my%20app.js", base, pagesUrl),
          resLink: normalizePageProblem({ kind: "resource", tag: "link", url: "styles/main.css" }, base, pagesUrl, "index.html", own),
          resScriptExternal: normalizePageProblem(
            { kind: "resource", tag: "script", url: "https://cdn.example.com/a.js" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          resImg: normalizePageProblem({ kind: "resource", tag: "img", url: "pic.png" }, base, pagesUrl, "index.html", own)?.message ?? "",
          resOther:
            normalizePageProblem({ kind: "resource", tag: "audio", url: "font.woff2" }, base, pagesUrl, "index.html", own)?.message ?? "",
          scriptOpaqueDropped: normalizePageProblem(
            { kind: "script", message: "Script error.", file: "", line: 0, stack: "" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptOpaqueWithFileKept:
            normalizePageProblem(
              { kind: "script", message: "Script error.", file: "https://pages.example.com/_d/tok/a.js", line: 1, stack: "" },
              base,
              pagesUrl,
              "index.html",
              own
            ) !== null,
          scriptResizeDropped: normalizePageProblem(
            { kind: "script", message: "ResizeObserver loop completed with undelivered notifications.", file: "", line: 0, stack: "" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptOwnPrefixDropped: normalizePageProblem(
            { kind: "script", message: "TypeError: x", file: `${own}frame.js`, line: 10, stack: "" },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptOwnStackDropped: normalizePageProblem(
            { kind: "script", message: "TypeError: x", file: "", line: 0, stack: `Error\n at ${own}tools.js:12:3` },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptFromStack: normalizePageProblem(
            {
              kind: "script",
              message: "TypeError: boom",
              file: "",
              line: 0,
              stack: "TypeError: boom\n at https://cdn.example.com/lib.js:9:1\n at https://pages.example.com/_d/tok/app.js:42:7",
            },
            base,
            pagesUrl,
            "index.html",
            own
          ),
          scriptFallbackPage: normalizePageProblem(
            { kind: "script", message: "Error: inline", file: "about:srcdoc", line: 0, stack: "" },
            base,
            pagesUrl,
            "about.html",
            own
          ),
        };

        observe("nav", { editClickOut, linkChecks, scopeChecks, problemChecks });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.BROWSER_LINK_TARGET_LIVE_SCOPE_PROBLEMS", "nav", obsOf(trace, "nav"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-leaked-document-file-href",
      law: "SHARED.BROWSER_LINK_TARGET_LIVE_SCOPE_PROBLEMS",
      history: "edit-click-page-in-text",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "nav"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  linkChecks: {
                    ...((o.value as Record<string, unknown>).linkChecks as Record<string, unknown>),
                    hrefFileHidden: "https://pages.example.com/_d/tok/img.png",
                  },
                },
              }
            : o
        );
      },
    },
  ],
  determinism: true,
});
