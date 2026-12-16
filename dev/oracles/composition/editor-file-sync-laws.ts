// Cross-module editor rendered-state <-> file sync coherence oracle:
//   - page-runtime/room/mirror.ts
//   - page-runtime/room/page.ts
//   - page-runtime/room/render.ts
//   - page-runtime/room/history.ts
//   - page-runtime/room/change.ts
//   - templates/shared/text/ui/input.ts
//   - templates/shared/text/api/rules.ts
//
// Law (`editor-rendered-state-matches-file`):
//   Over any sequence of typing, deleting, undo, redo, script-toggled `hidden` attributes, non-cancelable/cross-island
//   browser inputs, and outside whole-file saves (via Yjs + 3-way rebase), three invariants always hold:
//   (1) Immediate: each accepted edit, undo, or redo updates the live DOM synchronously during dispatch and propagates to
//       the shared Yjs file without waiting for an async server round-trip.
//   (2) Correct: once settled, the live DOM equals an independent fresh render of the saved file bytes (checked via
//       `differ` against a clean `SimDocument(savedBytes)`), and `page.state.doc === savedBytes`. Every undo or redo is
//       either saved to the file or refused visibly (never falling through to native browser undo, and never mutating the
//       file silently after `keepAsIs()` when a reload is refused).
//   (3) No flash: reconciling optimistic edits, undos, redos, and settled updates reuses live DOM elements whose open tag
//       was untouched (zero needless element replacements, preserving script-toggled `.hidden` state), and those whose
//       content was untouched while their open tag changed (their attributes set in place: a script-mounted demo stays).
//
// Law (`editor-clipboard-carries-text-and-basic-formatting`, driver in editor-clipboard.ts):
//   A copy out of the editor, of a page with fonts, colours, classes, data and quotes, puts on the clipboard HTML with
//   only headings, paragraphs, lists, bold, italic, code and links (quotes as plain paragraphs) and the text alone as
//   its plain text (list items as "- " and "1. ", no Markdown, no "> "); pasted back, that copy gives the same blocks
//   and copies the same again. Another app's HTML pasted in keeps only its structure and basic formatting, none of its
//   look; plain text pasted in is that text, its lines and paragraphs.
//
// Law (`editor-key-at-the-caret-after-a-change-from-elsewhere`, in editor-change-from-elsewhere.ts):
//   A change from elsewhere that the page can't show in place (a <head> put into a page that has none) leaves a page
//   that says it lacks the change, and a key typed at a paragraph's end goes there in the file.
//
// Survivors: 17 of the 21 faults that gaps.ts plants in mirror.ts's lines for attributes set in place are caught.
//   - An element the mirror never bound kept as the same node (1): the driver's page binds every element.
//   - The same content not checked (1): in the driver's histories, an element at the place of an old one's content
//     with its tag has its content. tests/unit/templates/history-moves-mirror.test.ts deletes one demo and restyles the next.
//   - An attribute set to the value it has (1), and the plan's kind as "" (1): a fresh render shows the same.

import { Arbitrary } from "effect";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import {
  type ClipboardHistory,
  ClipboardHistorySchema,
  type ClipboardObservation,
  driveEditorClipboard,
  expectedCopy,
  expectedFirst,
  expectedHtml,
  expectedPlainPaste,
} from "./editor-clipboard.ts";
import { driveEditorFileSync, type SyncHistory, SyncHistorySchema, type SyncObservation } from "./editor-file-sync-drive.ts";
import "./editor-change-from-elsewhere.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

defineOracle<SyncHistory, SyncHistory, null>({
  id: "composition.editor-file-sync",
  owns: [
    "page-runtime/room/mirror.ts",
    "page-runtime/room/core.ts",
    "page-runtime/room/page.ts",
    "page-runtime/room/render.ts",
    "page-runtime/room/history.ts",
    "page-runtime/room/change.ts",
    "templates/shared/text/ui/input.ts",
    "templates/shared/text/api/rules.ts",
  ],
  law: {
    id: "editor-rendered-state-matches-file",
    statement:
      "After any sequence of edits, undos, redos, script-toggled hidden attributes, browser native/cross-island inputs, and outside whole-file saves, each accepted change updates the rendered DOM immediately without replacing untouched, open-tag-untouched or content-untouched nodes (attributes alone set in place), settles to match an independent fresh render of the saved file bytes, and every undo or redo is either saved or refused visibly. Redoing a deletion removes only the original text left after an outside edit. If none remains, Redo explains why.",
    authority:
      "page-runtime/room/mirror.ts, page-runtime/room/core.ts, page-runtime/room/page.ts, page-runtime/room/render.ts, page-runtime/room/history.ts, page-runtime/room/change.ts, templates/shared/text/ui/input.ts, templates/shared/text/api/rules.ts",
  },
  arbitrary: Arbitrary.schema(SyncHistorySchema),
  states: [
    "immediate-type",
    "script-toggled-hidden",
    "empty-and-undo-preserved-node",
    "undo-saved",
    "redo-saved",
    "external-body-save",
    "external-overwrite",
    "external-attrs-save",
    "script-reloaded",
    "reload-stop-locked",
    "undo-refused-visibly",
    "undo-replaced-notified",
    "cross-island-prevented",
    "rejected-native-redrawn",
    "empty-block-sync",
    "boundary-audit",
    "redo-replaced",
    "redo-partial",
  ],
  histories: {
    fixedSeeds: [7, 42],
    runs: 30,
    constructed: [
      {
        name: "pete-pub-edit-empty-and-undo-preserves-live-node",
        enters: ["script-toggled-hidden", "empty-and-undo-preserved-node", "undo-saved", "redo-saved"],
        build: (): SyncHistory => ({
          actions: [
            { kind: "scriptRevealPubEdit", reveal: true },
            { kind: "type", target: "pub-edit", text: "E" },
            { kind: "emptyAndUndo", target: "pub-edit", thenRedo: true },
            { kind: "undo", via: "keydown" },
            { kind: "emptyAndUndo", target: "named", thenRedo: false },
          ],
        }),
      },
      {
        name: "external-saves-reload-stop-and-refused-undo",
        enters: [
          "immediate-type",
          "external-body-save",
          "external-overwrite",
          "external-attrs-save",
          "undo-replaced-notified",
          "script-reloaded",
          "reload-stop-locked",
          "undo-refused-visibly",
          "cross-island-prevented",
          "rejected-native-redrawn",
        ],
        build: (): SyncHistory => ({
          actions: [
            { kind: "type", target: "named", text: "!" },
            { kind: "externalBodySave", target: "notes", token: "agentA" },
            { kind: "externalBodySave", target: "named-overwrite", token: "agentB" },
            { kind: "externalAttrsSave" },
            { kind: "crossIslandDelete" },
            { kind: "rejectedNativeMutation" },
            { kind: "externalScriptSave", mode: "reload" },
            { kind: "type", target: "notes", text: " ok" },
            { kind: "externalScriptSave", mode: "reload-stopped" },
            { kind: "undo", via: "keydown" },
            { kind: "redo", via: "beforeinput" },
          ],
        }),
      },
      {
        name: "named-title-redo-after-full-and-partial-overwrites",
        enters: ["boundary-audit", "external-overwrite", "redo-replaced", "redo-partial", "empty-block-sync"],
        build: (): SyncHistory => ({
          actions: [
            { kind: "boundaryAudit" },
            { kind: "crossIslandDelete" },
            { kind: "externalBodySave", target: "named-overwrite", token: "agentA" },
            { kind: "undo", via: "beforeinput" },
            { kind: "boundaryAudit" },
            { kind: "emptyBlockSync" },
          ],
        }),
      },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: driveEditorFileSync }],
  check: (_plan, trace) => {
    const out = obsOf(trace, "out") as SyncObservation;
    if (!out.finalMatched || out.failures.length > 0) {
      const f = out.failures[0];
      return violation(
        "editor-rendered-state-matches-file",
        f ? `step[${f.step}].${f.action}` : "final",
        f ? f.reason : "final rendered state did not match saved file",
        { actual: f ?? out, expected: { failures: [], finalMatched: true } }
      );
    }
    return pass;
  },
  calibrations: [
    {
      name: "catches-diverged-dom-or-unsaved-undo",
      law: "editor-rendered-state-matches-file",
      difference: "replaced",
      history: "pete-pub-edit-empty-and-undo-preserves-live-node",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as SyncObservation),
                  finalMatched: false,
                  failures: [{ step: 0, action: "emptyAndUndo", reason: "replaced live DOM element node" }],
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});

const CLIPBOARD_LAW = "editor-clipboard-carries-text-and-basic-formatting";
const seg = (word: string, mark: string, dress = "bare") =>
  ({ word, mark, dress }) as ClipboardHistory["blocks"][number]["parts"][number][number];

defineOracle<ClipboardHistory, ClipboardHistory, null>({
  id: "composition.editor-clipboard",
  owns: [
    "contracts/page/clipboard.ts",
    "shared/browser/clipboard-read.ts",
    "templates/shared/text/ui/clipboard.ts",
    "page-runtime/reader/clipboard.ts",
  ],
  law: {
    id: CLIPBOARD_LAW,
    statement:
      "A copy out of the editor puts on the clipboard HTML with only headings, paragraphs, lists, bold, italic, code and links (no quotes, styles, classes or data) and the text alone as plain text (no Markdown, no quote marks); pasted back it gives the same blocks; another app's HTML pasted in keeps only its structure and basic formatting; plain text pasted in is that text.",
    authority: "contracts/page/clipboard.ts, shared/browser/clipboard-read.ts, templates/shared/text/ui/clipboard.ts",
    limits: ["The reader's copy (page-runtime/reader/clipboard.ts) ends in the same clipboardOf; its browser test covers it."],
  },
  arbitrary: Arbitrary.schema(ClipboardHistorySchema),
  states: [
    "copy-quote",
    "copy-list",
    "copy-nested-list",
    "copy-from-nested",
    "copy-code-block",
    "copy-heading",
    "copy-styled",
    "copy-link",
    "plain-line-break",
  ],
  histories: {
    fixedSeeds: [7, 42],
    runs: 25,
    constructed: [
      {
        name: "copy-from-a-nested-list",
        enters: ["copy-list", "copy-nested-list", "copy-from-nested", "copy-code-block"],
        build: (): ClipboardHistory => ({
          blocks: [
            { kind: "nested", parts: [[seg("alpha", "none")], [seg("beta", "strong", "span")], [seg("#1", "link")]] },
            { kind: "pre", parts: [[seg("x>y", "none")]] },
            { kind: "ul", parts: [[seg("2*3", "none")]] },
          ],
          plain: [[["alpha"]]],
        }),
      },
      {
        name: "pete-slack-quote-copy",
        enters: [
          "copy-quote",
          "copy-list",
          "copy-nested-list",
          "copy-code-block",
          "copy-heading",
          "copy-styled",
          "copy-link",
          "plain-line-break",
        ],
        build: (): ClipboardHistory => ({
          blocks: [
            { kind: "h2", parts: [[seg("alpha", "strong", "span")]] },
            { kind: "quote", parts: [[seg("Tom & Ann", "none", "class"), seg("*star*", "em")], [seg("x>y", "link", "span")]] },
            { kind: "ul", parts: [[seg("[note]", "code")], [seg("2*3", "strong", "class")]] },
            { kind: "ol", parts: [[seg("#1", "none")]] },
            { kind: "nested", parts: [[seg("beta", "em", "span")], [seg("snake_case", "none")]] },
            { kind: "pre", parts: [[seg("x>y", "none"), seg("*star*", "none")]] },
          ],
          plain: [[["alpha", "beta"], ["Ann's"]], [["2+2"]]],
        }),
      },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: driveEditorClipboard }],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as ClipboardObservation;
    const want = expectedCopy(plan.blocks);
    if (!out.copy.handled) return violation(CLIPBOARD_LAW, "copy", "the editor left the copy to the browser");
    const got = { html: out.copy.html, text: out.copy.text };
    return (
      differs(CLIPBOARD_LAW, "copy", got, want, "a copy's HTML or plain text is not the clean text of what was selected") ??
      differs(
        CLIPBOARD_LAW,
        "copy-one-line",
        out.first,
        expectedFirst(plan.blocks),
        "a copy of one line is not its inline HTML and text"
      ) ??
      (out.fromNested
        ? differs(
            CLIPBOARD_LAW,
            "copy-from-nested",
            out.fromNested,
            expectedCopy([{ kind: "ul", parts: plan.blocks[0].parts.slice(1) }, ...plan.blocks.slice(1)]),
            "a copy that starts in a nested list does not have its items at the top level"
          )
        : undefined) ??
      differs(
        CLIPBOARD_LAW,
        "round-trip",
        out.roundTrip.body,
        expectedHtml(plan.blocks, false),
        "a copy pasted back is not the same blocks"
      ) ??
      differs(CLIPBOARD_LAW, "round-trip-copy", out.roundTrip.again, got, "a copy pasted back copies differently") ??
      differs(
        CLIPBOARD_LAW,
        "rich-paste",
        out.richPaste,
        expectedHtml(plan.blocks, true),
        "another app's HTML did not paste as its structure alone"
      ) ??
      differs(CLIPBOARD_LAW, "plain-paste", out.plainPaste, expectedPlainPaste(plan.plain), "plain text did not paste as that text") ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches-quote-marks-in-plain-text",
      law: CLIPBOARD_LAW,
      history: "pete-slack-quote-copy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: { ...(o.value as ClipboardObservation), copy: { ...(o.value as ClipboardObservation).copy, text: "> Tom & Ann" } },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
