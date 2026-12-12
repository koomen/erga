// Erga Oracles for Text Editor Input Handling & DOM/Model Coherence (`templates/shared/text/ui/input.ts`, `page-runtime/room/render.ts`).
//
// Law 1 (`editor-input-no-silent-lock-or-divergence`):
//   Through any sequence of a person's typing and browser input behaviors (macOS inline predictive text, autocorrect
//   `insertReplacementText` — cancelable or non-cancelable, with `data` or `dataTransfer` — replacement-range `insertText`,
//   IME/dead-key composition including Safari commit order, interrupts, blur, cross-inline-tag edits, orphan composition
//   events, split text nodes, direct browser DOM mutations, and concurrent remote edits on valid HTML), the live DOM and
//   editor model never stay diverged, a valid paragraph is never silently locked (`.erga-locked`), inline markup stays
//   balanced, the caret stays placeable, and typing keeps working.
//
// Law 2 (`verify-locks-and-recovery`):
//   At initial attach (and structural reconcile), script-mutated text and malformed HTML stay locked silently without
//   overwriting script output, while same-text extension wrappers redraw cleanly; after load, a verified block whose DOM
//   drifts recovers in place (including nested-list items via in-place text reset), and any post-load lock notifies the user.

import { ChangeSet } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as M from "../../../shared/manuscript.ts";
import { same } from "../../../contracts/page/source.ts";
import { elOf, shows, textNodes } from "../../../page-runtime/room/core.ts";
import { verify } from "../../../page-runtime/room/render.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { mountSimEditor, type SimElement, SimText } from "./input-sim.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const InputActionSchema = Schema.Union([
  // Normal typing & deletion
  Schema.Struct({ kind: Schema.Literal("type"), text: Schema.Literals(["a", " ", "x", "…", "s"]) }),
  Schema.Struct({ kind: Schema.Literal("backspace") }),
  // macOS autocorrect / spellcheck / inline predictive text `insertReplacementText`
  Schema.Struct({
    kind: Schema.Literal("replaceText"),
    replacement: Schema.Literals(["operates!", "oracles", "…", "runs"]),
    backChars: Schema.Literals([0, 2, 4]),
    cancelable: Schema.Boolean,
    viaTransfer: Schema.Boolean,
    emptyData: Schema.Boolean,
  }),
  // `insertText` with a replacement target range (e.g. double-space period, smart quotes/ellipsis)
  Schema.Struct({
    kind: Schema.Literal("insertWithRange"),
    text: Schema.Literals(["…", ". ", "”"]),
    backChars: Schema.Literals([1, 2, 3]),
    cancelable: Schema.Boolean,
  }),
  // Standard IME / dead key composition (start -> update -> end)
  Schema.Struct({
    kind: Schema.Literal("compose"),
    draft: Schema.Literals(["´", "か", "op"]),
    final: Schema.Literals(["é", "仮", "operates", ""]),
    safariCommit: Schema.Boolean,
  }),
  // Composition interrupted by clicking another paragraph or blurring before compositionend
  Schema.Struct({
    kind: Schema.Literal("composeInterrupt"),
    draft: Schema.Literals(["´", "pred"]),
    interrupt: Schema.Literals(["other-para", "blur"]),
  }),
  // Orphan non-cancelable browser composition events (e.g. macOS inline predictive text / dictation / Safari cancel)
  Schema.Struct({
    kind: Schema.Literal("orphanComposition"),
    inputType: Schema.Literals(["insertCompositionText", "insertFromComposition", "deleteCompositionText"]),
    data: Schema.Literals(["ing", "s", ""]),
  }),
  // Direct browser/OS DOM text mutation (inline predictive text ghost/commit or autocorrect bypassing beforeinput)
  Schema.Struct({
    kind: Schema.Literal("directDomMutation"),
    insert: Schema.Literals(["s", " on"]),
    fireInput: Schema.Boolean,
  }),
  // Browser splits text node AND mutates text with caret placed in the new unowned text node
  Schema.Struct({
    kind: Schema.Literal("splitNodeMutation"),
    suffix: Schema.Literals(["!", "ing"]),
  }),
  // Composition across inline tag boundary (`<em>oracle</em> operates`)
  Schema.Struct({
    kind: Schema.Literal("composeAcrossInline"),
    finalText: Schema.Literals(["an oraculated"]),
  }),
  // Concurrent remote edit (collaborator / agent) in the same paragraph
  Schema.Struct({
    kind: Schema.Literal("remoteEdit"),
    prefix: Schema.Literals(["[r] ", "Note: "]),
  }),
]);

const DocShapeSchema = Schema.Literals(["plain", "inline"]);

const InputHistorySchema = Schema.Struct({
  doc: DocShapeSchema,
  actions: Schema.Array(InputActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});

type InputHistory = typeof InputHistorySchema.Type;
type InputAction = typeof InputActionSchema.Type;

interface StepSnapshot {
  readonly step: number;
  readonly action: string;
  readonly expectCoherent: boolean;
  readonly lockedCount: number;
  readonly lockedHtml: string[];
  readonly divergedUnits: { id: number; dom: string; model: string; showsOk: boolean }[];
  readonly composing: boolean;
  readonly validHtml: boolean;
  readonly emBalanced: boolean;
}

interface InputObservation {
  readonly steps: StepSnapshot[];
  readonly afterSentinelLocked: boolean;
  readonly sentinelInModel: boolean;
  readonly sentinelInDom: boolean;
  readonly finalDom: string;
  readonly finalModel: string;
  readonly transferApplied: boolean;
  readonly caretKeptOnInterrupt: boolean;
}

const DOC_HTML: Record<typeof DocShapeSchema.Type, string> = {
  plain: '<!doctype html><html><body><p id="p1">an oracle operates</p><p id="p2">second paragraph</p></body></html>',
  inline: '<!doctype html><html><body><p id="p1">an <em>oracle</em> operates</p><p id="p2">second paragraph</p></body></html>',
};

function firstTextNode(el: SimElement): SimText | null {
  for (const c of el.childNodes) {
    if (c instanceof SimText) return c;
    if (c.nodeType === 1) {
      const inner = firstTextNode(c as SimElement);
      if (inner) return inner;
    }
  }
  return null;
}

function lastTextNode(el: SimElement): SimText | null {
  for (let i = el.childNodes.length - 1; i >= 0; i--) {
    const c = el.childNodes[i]!;
    if (c instanceof SimText) return c;
    if (c.nodeType === 1) {
      const inner = lastTextNode(c as SimElement);
      if (inner) return inner;
    }
  }
  return null;
}

function snapshot(sim: ReturnType<typeof mountSimEditor>, step: number, action: string, expectCoherent: boolean): StepSnapshot {
  const core = sim.page.core;
  const lockedHtml: string[] = [];
  const divergedUnits: { id: number; dom: string; model: string; showsOk: boolean }[] = [];
  for (const u of core.units) {
    const el = elOf(core, u) as unknown as SimElement | undefined;
    if (!el) continue;
    if (el.classList.contains("erga-locked") || el.getAttribute("contenteditable") === "false") {
      lockedHtml.push(`<${el.localName} class="${el.getAttribute("class") ?? ""}">${el.textContent}</${el.localName}>`);
    }
    const showsOk = shows(core, u, el as unknown as Element);
    const domText = textNodes(core, el as unknown as Node)
      .map((n) => n.nodeValue ?? "")
      .join("");
    const modelText = u.runs.map((r) => r.text).join("");
    if (!showsOk || !same(domText, modelText)) {
      divergedUnits.push({ id: u.id, dom: domText, model: modelText, showsOk });
    }
  }
  const src = sim.page.state.doc.toString();
  const parsed = M.analyzeHtml(src);
  const emOpens = (src.match(/<em\b/gi) ?? []).length;
  const emCloses = (src.match(/<\/em>/gi) ?? []).length;
  return {
    step,
    action,
    expectCoherent,
    lockedCount: lockedHtml.length,
    lockedHtml,
    divergedUnits,
    composing: !!core.composing,
    validHtml: parsed.units.length >= 2,
    emBalanced: emOpens === emCloses,
  };
}

function placeCaretEndOfP1(sim: ReturnType<typeof mountSimEditor>): SimText | null {
  const p1 = sim.doc.querySelector("#p1");
  if (!p1) return null;
  const t = lastTextNode(p1);
  if (t) {
    sim.doc.getSelection().collapse(t, t.nodeValue.length);
  } else {
    sim.doc.getSelection().collapse(p1, 0);
  }
  sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
  return t;
}

function driveInputHistory(h: InputHistory, observe: (checkpoint: string, value: unknown) => void): void {
  const sim = mountSimEditor(DOC_HTML[h.doc]);
  const steps: StepSnapshot[] = [];
  let transferApplied = true;
  let caretKeptOnInterrupt = true;
  let silentDrift = false;

  for (let i = 0; i < h.actions.length; i++) {
    const a: InputAction = h.actions[i]!;
    const p1 = sim.doc.querySelector("#p1")!;
    const p2 = sim.doc.querySelector("#p2")!;
    let ranEditorEvent = false;

    switch (a.kind) {
      case "type": {
        placeCaretEndOfP1(sim);
        sim.browserInput({ inputType: "insertText", data: a.text, cancelable: true });
        ranEditorEvent = true;
        observe("reach", "typed");
        break;
      }
      case "backspace": {
        placeCaretEndOfP1(sim);
        sim.browserInput({ inputType: "deleteContentBackward", data: null, cancelable: true });
        ranEditorEvent = true;
        break;
      }
      case "replaceText": {
        const t = placeCaretEndOfP1(sim);
        if (t) {
          const end = t.nodeValue.length;
          const start = Math.max(0, end - a.backChars);
          sim.browserInput({
            inputType: "insertReplacementText",
            data: a.viaTransfer ? (a.emptyData ? "" : null) : a.replacement,
            dataTransferText: a.viaTransfer ? a.replacement : undefined,
            cancelable: a.cancelable,
            range: { node: t, start, end },
          });
          ranEditorEvent = true;
          if (a.viaTransfer && a.emptyData && a.cancelable) {
            const after = sim.page.core.units[0]!.runs.map((r) => r.text).join("");
            if (!after.includes(a.replacement)) transferApplied = false;
          }
          if (!a.cancelable) observe("reach", "non-cancelable-replace");
          else observe("reach", "cancelable-replace");
        }
        break;
      }
      case "insertWithRange": {
        const t = placeCaretEndOfP1(sim);
        if (t) {
          const end = t.nodeValue.length;
          const start = Math.max(0, end - a.backChars);
          sim.browserInput({
            inputType: "insertText",
            data: a.text,
            cancelable: a.cancelable,
            range: { node: t, start, end },
          });
          ranEditorEvent = true;
          observe("reach", "range-insert");
        }
        break;
      }
      case "compose": {
        const t = placeCaretEndOfP1(sim);
        if (t) {
          const baseLen = t.nodeValue.length;
          sim.doc.dispatch({ type: "compositionstart", target: sim.doc.body, cancelable: false, data: "" });
          sim.browserInput({
            inputType: "insertCompositionText",
            data: a.draft,
            cancelable: false,
            isComposing: true,
            range: { node: t, start: baseLen, end: baseLen },
          });
          sim.doc.dispatch({ type: "compositionupdate", target: sim.doc.body, cancelable: false, data: a.draft });
          // A room update asks for the slash menu even when only the other paragraph changed.
          // The unfinished word belongs to the keyboard until commit, not to DOM drift recovery.
          const other = sim.page.core.units[1].runs[0].from;
          sim.page.applyExternal(ChangeSet.of({ from: other, insert: "x" }, sim.page.state.doc.length));
          sim.page.editor!.slashText();
          observe("draft", t.isConnected && t.nodeValue.endsWith(a.draft));
          if (a.safariCommit) {
            sim.browserInput({
              inputType: "deleteCompositionText",
              data: null,
              cancelable: false,
              isComposing: true,
              mutateDom: () => {
                t.nodeValue = t.nodeValue.slice(0, baseLen);
                sim.doc.getSelection().collapse(t, baseLen);
              },
            });
            sim.browserInput({
              inputType: "insertFromComposition",
              data: a.final,
              cancelable: false,
              isComposing: true,
              range: { node: t, start: baseLen, end: baseLen },
            });
            observe("reach", "safari-composition");
          } else {
            sim.browserInput({
              inputType: "insertCompositionText",
              data: a.final,
              cancelable: false,
              isComposing: true,
              range: { node: t, start: baseLen, end: t.nodeValue.length },
            });
            observe("reach", "standard-composition");
          }
          sim.doc.dispatch({ type: "compositionend", target: sim.doc.body, cancelable: false, data: a.final });
          ranEditorEvent = true;
        }
        break;
      }
      case "composeInterrupt": {
        const t = placeCaretEndOfP1(sim);
        if (t) {
          const baseLen = t.nodeValue.length;
          sim.doc.dispatch({ type: "compositionstart", target: sim.doc.body, cancelable: false, data: "" });
          sim.browserInput({
            inputType: "insertCompositionText",
            data: a.draft,
            cancelable: false,
            isComposing: true,
            range: { node: t, start: baseLen, end: baseLen },
          });
          if (a.interrupt === "other-para") {
            const from = sim.page.core.units[0].runs[0]?.from;
            if (from != null) sim.page.applyExternal(ChangeSet.of({ from, insert: "r" }, sim.page.state.doc.length));
            const t2 = lastTextNode(p2)!;
            sim.doc.getSelection().collapse(t2, t2.nodeValue.length);
            sim.doc.dispatch({ type: "compositionend", target: sim.doc.body, cancelable: false, data: a.draft });
            const focusNow = sim.doc.getSelection().focusNode;
            if (!focusNow || !p2.contains(focusNow)) caretKeptOnInterrupt = false;
          } else {
            sim.doc.getSelection().removeAllRanges();
            sim.doc.dispatch({ type: "compositionend", target: sim.doc.documentElement, cancelable: false, data: a.draft });
          }
          ranEditorEvent = true;
          observe("reach", "compose-interrupt");
        }
        break;
      }
      case "orphanComposition": {
        const t = placeCaretEndOfP1(sim);
        if (t) {
          const baseLen = t.nodeValue.length;
          sim.browserInput({
            inputType: a.inputType,
            data: a.data,
            cancelable: false,
            isComposing: a.inputType === "insertCompositionText",
            mutateDom: () => {
              if (a.inputType === "deleteCompositionText" && baseLen > 0) {
                t.nodeValue = t.nodeValue.slice(0, baseLen - 1);
                sim.doc.getSelection().collapse(t, baseLen - 1);
              } else {
                t.nodeValue = t.nodeValue + a.data;
                sim.doc.getSelection().collapse(t, t.nodeValue.length);
              }
            },
          });
          ranEditorEvent = true;
          observe("reach", "orphan-composition");
        }
        break;
      }
      case "directDomMutation": {
        const t = placeCaretEndOfP1(sim);
        if (t) {
          t.nodeValue = t.nodeValue + a.insert;
          sim.doc.getSelection().collapse(t, t.nodeValue.length);
          if (a.fireInput) {
            sim.doc.dispatch({
              type: "input",
              target: sim.doc.body,
              cancelable: false,
              isComposing: false,
              inputType: "insertReplacementText",
              data: a.insert,
            });
            ranEditorEvent = true;
          } else {
            silentDrift = true;
          }
          observe("reach", "direct-dom-mutation");
        }
        break;
      }
      case "splitNodeMutation": {
        const t = placeCaretEndOfP1(sim);
        if (t && t.nodeValue.length >= 2) {
          const mid = Math.floor(t.nodeValue.length / 2);
          const tail = t.nodeValue.slice(mid) + a.suffix;
          t.nodeValue = t.nodeValue.slice(0, mid);
          const extra = sim.doc.createTextNode(tail);
          t.parentNode!.appendChild(extra);
          sim.doc.getSelection().collapse(extra, extra.nodeValue.length);
          silentDrift = true;
          observe("reach", "split-node-mutation");
        }
        break;
      }
      case "composeAcrossInline": {
        const first = firstTextNode(p1);
        const last = lastTextNode(p1);
        if (first && last && first !== last) {
          sim.doc.getSelection().collapse(last, 0);
          sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
          sim.doc.dispatch({ type: "compositionstart", target: sim.doc.body, cancelable: false, data: "" });
          const em = p1.querySelector("em");
          if (em && em.firstChild instanceof SimText) {
            em.firstChild.nodeValue = "orac";
            last.nodeValue = "ulated";
            sim.doc.getSelection().collapse(last, last.nodeValue.length);
          }
          sim.doc.dispatch({ type: "compositionend", target: sim.doc.body, cancelable: false, data: a.finalText });
          ranEditorEvent = true;
          observe("reach", "compose-across-inline");
        }
        break;
      }
      case "remoteEdit": {
        const u0 = sim.page.core.units[0];
        if (u0 && u0.runs.length > 0) {
          const at = u0.runs[0]!.from;
          const src = sim.page.state.doc.toString();
          const ch = ChangeSet.of({ from: at, to: at, insert: a.prefix }, src.length);
          sim.page.applyExternal(ch);
          ranEditorEvent = true;
          observe("reach", "remote-edit");
        }
        break;
      }
    }
    if (ranEditorEvent) silentDrift = false;
    steps.push(snapshot(sim, i, a.kind, !silentDrift));
  }

  // Final liveness check: place caret at end of #p1 and type sentinel "Z" — paragraph must stay unlocked and accept typing.
  placeCaretEndOfP1(sim);
  sim.browserInput({ inputType: "insertText", data: "Z", cancelable: true });

  const p1Final = sim.doc.querySelector("#p1")!;
  const u0Final = sim.page.core.units[0]!;
  const afterSentinelLocked = p1Final.classList.contains("erga-locked") || p1Final.getAttribute("contenteditable") === "false";
  const finalModel = u0Final.runs.map((r) => r.text).join("");
  const finalDom = textNodes(sim.page.core, p1Final as unknown as Node)
    .map((n) => n.nodeValue ?? "")
    .join("");
  const sentinelInModel = finalModel.endsWith("Z");
  const sentinelInDom = finalDom.endsWith("Z");

  observe("out", {
    steps,
    afterSentinelLocked,
    sentinelInModel,
    sentinelInDom,
    finalDom,
    finalModel,
    transferApplied,
    caretKeptOnInterrupt,
  } satisfies InputObservation);
}

defineOracle({
  id: "page.editor-input-coherence",
  owns: ["page-runtime/room/render.ts", "templates/shared/text/ui/input.ts"],
  law: {
    id: "editor-input-no-silent-lock-or-divergence",
    statement:
      "Through any sequence of typing, autocorrect/spellcheck/predictive-text replacements (cancelable or non-cancelable), IME/composition edge cases (Safari commit order, interrupts, orphan events, inline boundaries), split/mutated DOM text nodes, and concurrent remote edits on valid HTML, live DOM and model stay coherent, inline tags stay balanced, no valid paragraph is silently locked (.erga-locked), and typing keeps working.",
    authority: "templates/shared/text/ui/input.ts, page-runtime/room/render.ts",
  },
  arbitrary: Arbitrary.schema(InputHistorySchema),
  states: [
    "typed",
    "cancelable-replace",
    "non-cancelable-replace",
    "range-insert",
    "standard-composition",
    "safari-composition",
    "compose-interrupt",
    "orphan-composition",
    "direct-dom-mutation",
    "split-node-mutation",
    "compose-across-inline",
    "remote-edit",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      {
        name: "typing-and-replacements-and-remote",
        enters: ["typed", "cancelable-replace", "non-cancelable-replace", "range-insert", "remote-edit"],
        build: (): InputHistory => ({
          doc: "plain",
          actions: [
            { kind: "type", text: "a" },
            { kind: "replaceText", replacement: "runs", backChars: 4, cancelable: true, viaTransfer: true, emptyData: true },
            { kind: "replaceText", replacement: "operates!", backChars: 2, cancelable: false, viaTransfer: false, emptyData: false },
            { kind: "insertWithRange", text: "…", backChars: 2, cancelable: true },
            { kind: "remoteEdit", prefix: "[r] " },
          ],
        }),
      },
      {
        name: "composition-safari-interrupt-orphan-split-and-inline",
        enters: [
          "standard-composition",
          "safari-composition",
          "compose-interrupt",
          "orphan-composition",
          "direct-dom-mutation",
          "split-node-mutation",
          "compose-across-inline",
        ],
        build: (): InputHistory => ({
          doc: "inline",
          actions: [
            { kind: "compose", draft: "´", final: "é", safariCommit: false },
            { kind: "compose", draft: "か", final: "仮", safariCommit: true },
            { kind: "composeInterrupt", draft: "pred", interrupt: "other-para" },
            { kind: "composeInterrupt", draft: "´", interrupt: "blur" },
            { kind: "orphanComposition", inputType: "insertFromComposition", data: "s" },
            { kind: "directDomMutation", insert: " on", fireInput: true },
            { kind: "splitNodeMutation", suffix: "!" },
            { kind: "composeAcrossInline", finalText: "an oraculated" },
          ],
        }),
      },
    ],
  },
  model: () => ({ ok: true }),
  targets: [{ name: "real", kind: "real", drive: driveInputHistory }],
  check: (_h, trace) => {
    const out = obsOf(trace, "out") as InputObservation | undefined;
    if (!out) return violation("editor-input-no-silent-lock-or-divergence", "out", "missing observation");
    if (trace.some((o) => o.checkpoint == "draft" && !o.value)) {
      return violation("editor-input-no-silent-lock-or-divergence", "draft", "a remote edit replaced the unfinished word");
    }
    if (!out.transferApplied) {
      return violation(
        "editor-input-no-silent-lock-or-divergence",
        "transferApplied",
        "insertReplacementText with empty data ignored dataTransfer text",
        { actual: false, expected: true }
      );
    }
    if (!out.caretKeptOnInterrupt) {
      return violation(
        "editor-input-no-silent-lock-or-divergence",
        "caretKeptOnInterrupt",
        "compositionend interrupted by clicking another paragraph yanked caret away from the clicked paragraph",
        { actual: false, expected: true }
      );
    }
    for (const s of out.steps) {
      if (s.lockedCount > 0) {
        return violation(
          "editor-input-no-silent-lock-or-divergence",
          `step[${s.step}]:${s.action}`,
          "valid paragraph became silently locked (.erga-locked / contenteditable=false)",
          { actual: s.lockedHtml, expected: [] }
        );
      }
      if (s.composing) {
        return violation(
          "editor-input-no-silent-lock-or-divergence",
          `step[${s.step}]:${s.action}`,
          "editor remained stuck in composing=true after action completed",
          { actual: true, expected: false }
        );
      }
      if (!s.validHtml || !s.emBalanced) {
        return violation(
          "editor-input-no-silent-lock-or-divergence",
          `step[${s.step}]:${s.action}`,
          "action produced unbalanced or invalid HTML structure",
          { actual: { validHtml: s.validHtml, emBalanced: s.emBalanced }, expected: { validHtml: true, emBalanced: true } }
        );
      }
      if (s.expectCoherent && s.divergedUnits.length > 0) {
        return violation(
          "editor-input-no-silent-lock-or-divergence",
          `step[${s.step}]:${s.action}`,
          "live DOM diverged from editor model after browser input",
          { actual: s.divergedUnits, expected: [] }
        );
      }
    }
    if (out.afterSentinelLocked) {
      return violation(
        "editor-input-no-silent-lock-or-divergence",
        "sentinel",
        "paragraph became locked (.erga-locked) on subsequent typing",
        { actual: { locked: true, dom: out.finalDom, model: out.finalModel }, expected: { locked: false } }
      );
    }
    if (!out.sentinelInModel || !out.sentinelInDom || !same(out.finalDom, out.finalModel)) {
      return violation("editor-input-no-silent-lock-or-divergence", "sentinel", "subsequent typing failed or left DOM/model diverged", {
        actual: { sentinelInModel: out.sentinelInModel, sentinelInDom: out.sentinelInDom, dom: out.finalDom, model: out.finalModel },
        expected: { sentinelInModel: true, sentinelInDom: true, matched: true },
      });
    }
    return pass;
  },
  calibrations: [
    {
      name: "silent-lock-on-typing-caught",
      law: "editor-input-no-silent-lock-or-divergence",
      difference: "locked",
      history: "typing-and-replacements-and-remote",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as InputObservation), afterSentinelLocked: true } } : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 2: verify() lock-vs-recovery boundaries (`page-runtime/room/render.ts`)
// ===========================================================================

const VerifyScenarioSchema = Schema.Struct({
  driftText: Schema.Literals([" drifted", "!", " extra words"]),
  scriptText: Schema.Literals(["Sunny, 21 degrees", "42 clicks"]),
});

type VerifyScenario = typeof VerifyScenarioSchema.Type;

defineOracle({
  id: "page.verify-locks-and-recovery",
  owns: ["page-runtime/room/render.ts"],
  law: {
    id: "verify-recovers-verified-blocks-and-preserves-load-locks",
    statement:
      "At initial attach, script-mutated units and malformed HTML lock silently without overwriting script output, while same-text extension wrappers redraw; after load, verify() recovers drifted blocks (both flat and nested-list items) without locking, preserves load-locked script units across sibling structural edits, and emits a notice if an unrecoverable post-load lock occurs.",
    authority: "page-runtime/room/render.ts",
  },
  arbitrary: Arbitrary.schema(VerifyScenarioSchema),
  states: ["load-script-locked", "load-malformed-locked", "load-wrapper-redrawn", "nested-list-recovered", "unrecoverable-notified"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    constructed: [
      {
        name: "all-verify-boundaries",
        enters: ["load-script-locked", "load-malformed-locked", "load-wrapper-redrawn", "nested-list-recovered", "unrecoverable-notified"],
        build: (): VerifyScenario => ({ driftText: " drifted", scriptText: "Sunny, 21 degrees" }),
      },
    ],
  },
  model: (h) => ({
    scriptLockedAtLoad: true,
    scriptTextKept: h.scriptText,
    loadNotices: 0,
    scriptKeptAfterEnter: h.scriptText,
    scriptLockedAfterEnter: true,
    malformedLocked: true,
    wrapperUnlocked: true,
    nestedRecovered: true,
    nestedChildPreserved: true,
    unrecoverableLocked: true,
    unrecoverableNotified: true,
    readOnlyIgnoresInput: true,
    emptyComposeCancelRecovered: true,
    perRunShiftRecovered: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        // 1. Script-mutated #now + extension-wrapped #wrap + editable #ok
        const html1 =
          '<!doctype html><html><body><p id="ok">Hello</p><p id="now">Loading…</p><p id="wrap">Word</p><ul><li id="li1">Parent<ul><li id="li2">Child</li></ul></li></ul></body></html>';
        const sim1 = mountSimEditor(html1, (doc) => {
          doc.querySelector("#now")!.textContent = h.scriptText;
          // Extension splits #wrap into a <span> with identical text before attach
          const wrap = doc.querySelector("#wrap")!;
          wrap.replaceChildren();
          const sp = doc.createElement("span");
          sp.appendChild(doc.createTextNode("Word"));
          wrap.appendChild(sp);
        });
        const nowEl = sim1.doc.querySelector("#now")!;
        const wrapEl = sim1.doc.querySelector("#wrap")!;
        const scriptLockedAtLoad = nowEl.classList.contains("erga-locked");
        const scriptTextKept = nowEl.textContent;
        const loadNotices = sim1.notices.length;
        const wrapperUnlocked = !wrapEl.classList.contains("erga-locked") && wrapEl.textContent === "Word";
        if (scriptLockedAtLoad) observe("reach", "load-script-locked");
        if (wrapperUnlocked) observe("reach", "load-wrapper-redrawn");

        // Pressing Enter in #ok reconciles <body>: #now must stay locked with its script text untouched!
        const okEl = sim1.doc.querySelector("#ok")!;
        sim1.doc.getSelection().collapse(okEl.firstChild!, 5);
        sim1.browserInput({ inputType: "insertParagraph", data: null, cancelable: true });
        const scriptKeptAfterEnter = sim1.doc.querySelector("#now")!.textContent;
        const scriptLockedAfterEnter = sim1.doc.querySelector("#now")!.classList.contains("erga-locked");

        // Drift a nested-list <li>'s text node (unit.contentTo < unit.node.closeFrom) and verify() recovers via setTexts without losing nested <ul>!
        const li1 = sim1.doc.querySelector("#li1")!;
        const li1Unit = sim1.page.core.units.find((u) => elOf(sim1.page.core, u) === (li1 as unknown as Element))!;
        (li1.firstChild as SimText).nodeValue += h.driftText;
        const nestedRecovered =
          verify(sim1.page.core, li1Unit) && !li1.classList.contains("erga-locked") && (li1.firstChild as SimText).nodeValue === "Parent";
        const nestedChildPreserved = sim1.doc.querySelector("#li2")?.textContent === "Child";
        if (nestedRecovered && nestedChildPreserved) observe("reach", "nested-list-recovered");

        // 2. Malformed HTML at load stays locked
        const html2 = '<!doctype html><html><body><p id="bad">Wrong</h2> tag</p></body></html>';
        const sim2 = mountSimEditor(html2);
        const malformedLocked = sim2.doc.querySelector("#bad")!.classList.contains("erga-locked");
        if (malformedLocked) observe("reach", "load-malformed-locked");

        // 3. Unrecoverable post-load verify() (e.g. detached text node inside nested-list unit whose contentTo < closeFrom) locks AND notifies user
        const li1Child = li1.firstChild as SimText;
        li1Child.remove();
        const noticesBefore = sim1.notices.length;
        const okAfterDetach = verify(sim1.page.core, li1Unit);
        const unrecoverableLocked = !okAfterDetach && li1.classList.contains("erga-locked");
        const unrecoverableNotified = sim1.notices.length > noticesBefore && sim1.notices.at(-1)!.trim().length > 0;
        if (unrecoverableLocked && unrecoverableNotified) observe("reach", "unrecoverable-notified");

        // 3b. Read-only mode ignores native `input` events without mutating the model
        const srcBeforeRo = sim1.page.state.doc.toString();
        sim1.page.setReadOnly(true);
        const okTxt = sim1.doc.querySelector("#ok")!.firstChild as SimText;
        okTxt.nodeValue += "!";
        sim1.doc.dispatch({ type: "input", target: sim1.doc.body, cancelable: false, inputType: "insertText", data: "!" });
        const readOnlyIgnoresInput = sim1.page.state.doc.toString() === srcBeforeRo;
        sim1.page.setReadOnly(false);

        // 4. Empty block cancelled composition & per-run character shift with same total text
        const html3 = '<!doctype html><html><body><p id="e"><br></p><p id="m"><em>ab</em>cd</p></body></html>';
        const sim3 = mountSimEditor(html3);
        const eEl = sim3.doc.querySelector("#e")!;
        const emptyTxt = sim3.doc.createTextNode("");
        eEl.appendChild(emptyTxt);
        sim3.doc.getSelection().collapse(emptyTxt, 0);
        sim3.doc.dispatch({ type: "compositionstart", target: sim3.doc.body, cancelable: false, data: "" });
        sim3.doc.dispatch({ type: "compositionend", target: sim3.doc.body, cancelable: false, data: "" });
        const emptyComposeCancelRecovered = !eEl.classList.contains("erga-locked") && !eEl.childNodes.includes(emptyTxt);

        const mEl = sim3.doc.querySelector("#m")!;
        const emTxt = mEl.querySelector("em")!.firstChild as SimText;
        const tailTxt = mEl.lastChild as SimText;
        sim3.doc.getSelection().collapse(tailTxt, 0);
        sim3.doc.dispatch({ type: "compositionstart", target: sim3.doc.body, cancelable: false, data: "" });
        emTxt.nodeValue = "a";
        tailTxt.nodeValue = "bcd";
        sim3.doc.dispatch({ type: "compositionend", target: sim3.doc.body, cancelable: false, data: "" });
        const mUnit = sim3.page.core.units[1]!;
        const perRunShiftRecovered = shows(sim3.page.core, mUnit, mEl as unknown as Element) && !mEl.classList.contains("erga-locked");

        observe("out", {
          scriptLockedAtLoad,
          scriptTextKept,
          loadNotices,
          scriptKeptAfterEnter,
          scriptLockedAfterEnter,
          malformedLocked,
          wrapperUnlocked,
          nestedRecovered,
          nestedChildPreserved,
          unrecoverableLocked,
          unrecoverableNotified,
          readOnlyIgnoresInput,
          emptyComposeCancelRecovered,
          perRunShiftRecovered,
        });
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("verify-recovers-verified-blocks-and-preserves-load-locks", "out", obsOf(trace, "out"), exp, "verify boundary diverged") ??
    pass,
  calibrations: [
    {
      name: "silent-unrecoverable-lock-caught",
      law: "verify-recovers-verified-blocks-and-preserves-load-locks",
      difference: "diverged",
      history: "all-verify-boundaries",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), unrecoverableNotified: false } } : o
        ),
    },
  ],
  determinism: true,
});

// The first line stays put in the layout. The line being typed moves down a row and back when
// someone else inserts a paragraph and deletes it. Check both frames independently of the editor.
const writer = Schema.Struct({
  height: Schema.Int.check(Schema.isBetween({ minimum: 12, maximum: 80 })),
  scroll: Schema.Literals([0, 240]),
  finish: Schema.Literals(["日本", "é", ""]),
});
defineOracle({
  id: "page.writer-line",
  owns: ["page-runtime/room/render.ts", "templates/shared/text/ui/input.ts"],
  law: {
    id: "writer-keeps-line-and-word",
    statement:
      "Each nearby edit leaves the visible typing line at the same height. A confirmed word goes there once, cancellation leaves no word, and neither erases a concurrent edit.",
    authority: "page-runtime/room/render.ts, page-runtime/room/page.ts, templates/shared/text/ui/input.ts",
  },
  arbitrary: Arbitrary.schema(writer),
  states: ["word", "cancel"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 12,
    constructed: [
      { name: "in-view", enters: ["word"], build: () => ({ height: 47, scroll: 240, finish: "日本" }) as const },
      { name: "cancel", enters: ["cancel"], build: () => ({ height: 16, scroll: 0, finish: "" }) as const },
    ],
  },
  model: (h) => ({ tops: [140, 140], words: "North second paragraph" + h.finish + "z" }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        const { doc, win, page, browserInput } = mountSimEditor(DOC_HTML.plain);
        const p = doc.querySelector("#p2")!,
          t = firstTextNode(p)!;
        doc.getSelection().collapse(t, t.length);
        doc.dispatch({ type: "selectionchange", target: doc.body, cancelable: false });
        win.scrollY = h.scroll;
        win.scrollBy = ({ top = 0 }: ScrollToOptions = {}) => {
          win.scrollY += top;
        };
        const top = () => 140 + h.scroll - win.scrollY + (doc.querySelector("#near") ? h.height : 0);
        const range = doc.createRange.bind(doc);
        doc.createRange = () => {
          const r = range();
          const rects = r.getClientRects.bind(r);
          r.getClientRects = () => rects().map((b) => ({ ...b, top: r.startContainer == t ? top() : 0 }));
          return r;
        };
        const near = '<p id="near">Nearby</p>';
        const at = page.core.units[1].from;
        const change = (from: number, insert: string, to = from) =>
          page.applyExternal(ChangeSet.of({ from, to, insert }, page.state.doc.length));
        change(at, near);
        const first = top();
        change(at, "", at + near.length);
        const tops = [first, top()];
        doc.dispatch({ type: "compositionstart", target: doc.body, cancelable: false, data: "" });
        const start = t.length;
        t.nodeValue += "に";
        doc.getSelection().collapse(t, t.length);
        doc.dispatch({ type: "compositionupdate", target: doc.body, cancelable: false, data: "に" });
        change(page.core.units[1].runs[0].from, "North ");
        page.editor!.slashText();
        t.nodeValue = t.nodeValue.slice(0, start) + h.finish;
        doc.getSelection().collapse(t, t.length);
        doc.dispatch({ type: "compositionend", target: doc.body, cancelable: false, data: h.finish });
        browserInput({ inputType: "insertText", data: "z" });
        observe("reach", h.finish ? "word" : "cancel");
        observe("out", { tops, words: p.textContent });
      },
    },
  ],
  check: (_h, trace, exp) => differs("writer-keeps-line-and-word", "out", obsOf(trace, "out"), exp, "typing line or word moved") ?? pass,
  calibrations: [
    {
      name: "jump-back",
      law: "writer-keeps-line-and-word",
      difference: "moved",
      history: "in-view",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { checkpoint: "out", value: { ...(o.value as object), tops: [187, 140] } } : o)),
    },
  ],
  determinism: true,
});
