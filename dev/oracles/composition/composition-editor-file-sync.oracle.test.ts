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
//       was untouched (zero needless element replacements, preserving script-toggled `.hidden` state).

import { EditorSelection, EditorState } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { applyChanges as applyYjs, deltaToChanges, files as yFiles } from "../../../document/model/content.ts";
import { rebaseWithDrops } from "../../../document/model/merge.ts";
import { differ } from "../../../page-runtime/room/check.ts";
import { elOf, posFromDOM, shows } from "../../../page-runtime/room/core.ts";
import { history, historyField, historyReplaced, isolateHistory } from "../../../page-runtime/room/history.ts";
import type { Page } from "../../../page-runtime/room/page.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import * as M from "../../../shared/manuscript.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import { mountSimEditor, SimDocument, type SimElement, SimText } from "../page/input-sim.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const INITIAL_HTML = [
  "<!doctype html>",
  "<html>",
  "<head><title>Initial Title</title><style>.e-who small { display: block; }</style></head>",
  "<body>",
  '<div class="e-share-row" id="m-org-row">',
  '  <span class="e-face" id="m-org-icon"><svg viewBox="0 0 24 24"><path d="M4 20h16"/></svg></span>',
  '  <div class="e-who" id="org-who">',
  '    <span data-org-title="named">Everyone in the example.com org</span>',
  '    <span data-org-title="fallback" hidden>Everyone on this server</span>',
  '    <small data-org-sub="on">Anyone in example.com can open</small>',
  '    <small data-org-sub="off" hidden>Off</small>',
  "  </div>",
  "</div>",
  '<div class="e-share-row" id="m-link-row">',
  '  <div class="e-who" id="link-who">',
  "    <span>Anyone with the link</span>",
  '    <small data-link-sub="signin-org">Must sign in to example.com</small>',
  '    <small data-link-sub="pub-edit" hidden>Signed-out visitors can view; sign in to edit</small>',
  '    <small data-link-sub="off" hidden>Off</small>',
  "  </div>",
  "</div>",
  '<section id="stat-box"><div id="stat-text">Count</div><button>Bump</button></section>',
  '<p id="notes">Initial <em>plain</em> <span>bare</span> <small id="keep-tag">kept</small><br>note.</p>',
  "<script>const ver = 1;</script>",
  "</body>",
  "</html>",
].join("\n");

const SyncActionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("type"),
    target: Schema.Literals(["named", "pub-edit", "notes"]),
    text: Schema.Literals(["!", " ok", "E"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("emptyAndUndo"),
    target: Schema.Literals(["named", "pub-edit"]),
    thenRedo: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal("undo"), via: Schema.Literals(["keydown", "beforeinput"]) }),
  Schema.Struct({ kind: Schema.Literal("redo"), via: Schema.Literals(["keydown", "beforeinput"]) }),
  Schema.Struct({ kind: Schema.Literal("scriptRevealPubEdit"), reveal: Schema.Boolean }),
  Schema.Struct({
    kind: Schema.Literal("externalBodySave"),
    target: Schema.Literals(["notes", "named-overwrite"]),
    token: Schema.Literals(["agentA", "agentB"]),
  }),
  Schema.Struct({ kind: Schema.Literal("externalScriptSave"), mode: Schema.Literals(["reload", "reload-stopped"]) }),
  Schema.Struct({ kind: Schema.Literal("crossIslandDelete") }),
  Schema.Struct({ kind: Schema.Literal("rejectedNativeMutation") }),
  Schema.Struct({ kind: Schema.Literal("emptyBlockSync") }),
  Schema.Struct({ kind: Schema.Literal("boundaryAudit") }),
]);

const SyncHistorySchema = Schema.Struct({
  actions: Schema.Array(SyncActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});

type SyncHistory = typeof SyncHistorySchema.Type;
type SyncAction = typeof SyncActionSchema.Type;

interface StepFailure {
  readonly step: number;
  readonly action: string;
  readonly reason: string;
  readonly detail?: unknown;
}

interface SyncObservation {
  readonly failures: StepFailure[];
  readonly totalSteps: number;
  readonly finalMatched: boolean;
}

const TARGET_SEL: Record<"named" | "pub-edit" | "notes", string> = {
  named: 'span[data-org-title="named"]',
  "pub-edit": 'small[data-link-sub="pub-edit"]',
  notes: "#notes",
};

function findTextNode(el: SimElement): SimText | null {
  for (const c of el.childNodes) {
    if (c instanceof SimText) return c;
    if (c.nodeType === 1) {
      const inner = findTextNode(c as SimElement);
      if (inner) return inner;
    }
  }
  return null;
}

/** Compares live DOM against an independent fresh render of `savedBytes` via `differ`, ignoring script-toggled `hidden`. */
function domDiffAgainstFresh(liveDoc: SimDocument, savedBytes: string, page: Page, scriptToggledHidden: WeakSet<object>): string | null {
  const fresh = new SimDocument(savedBytes);
  const d = differ(
    liveDoc.body as unknown as Element,
    fresh.body as unknown as Element,
    () => false,
    () => false,
    (el, name) => name === "hidden" && scriptToggledHidden.has(el),
    (n) => !!page.core.mirror?.sourceOf(n)
  );
  return d ? d.message : null;
}

function driveEditorFileSync(plan: SyncHistory, observe: (cp: string, val: unknown) => void): void {
  // Authoritative Yjs "saved file" replica (models server room + bridge whole-file saves)
  const yDoc = new Y.Doc();
  const yText = new Y.Text();
  yText.insert(0, INITIAL_HTML);
  yFiles(yDoc).set("index.html", yText);
  const LOCAL = { tab: true };
  const REMOTE = { external: true };

  // Mount live editor bound to Yjs replica (same contract as page-runtime/room/frame.ts)
  let sim = mountSimEditor(INITIAL_HTML);
  let scriptToggledHidden = new WeakSet<object>();
  let pubEditRevealed = false;
  const failures: StepFailure[] = [];

  const bindPageToYjs = (mounted: typeof sim) => {
    mounted.page.core.listeners.push((u) => {
      if (u.changes && !u.remote) {
        yDoc.transact(() => {
          applyYjs(yText, u.changes!);
        }, LOCAL);
      }
    });
  };
  bindPageToYjs(sim);

  // Relay external Yjs edits to the active page (just like Collab.observer -> page.applyExternal)
  yText.observe((ev, tr) => {
    if (tr.origin === LOCAL) return;
    let ins = 0,
      del = 0;
    for (const op of ev.delta) {
      if (typeof op.insert === "string") ins += op.insert.length;
      else if (op.delete != null) del += op.delete;
    }
    const before = yText.length - ins + del;
    sim.page.applyExternal(deltaToChanges(ev.delta, before));
  });

  const revealPubEdit = (reveal: boolean) => {
    const signIn = sim.doc.querySelector('small[data-link-sub="signin-org"]');
    const pubEdit = sim.doc.querySelector('small[data-link-sub="pub-edit"]');
    if (!signIn || !pubEdit) return;
    if (reveal) {
      signIn.setAttribute("hidden", "");
      pubEdit.removeAttribute("hidden");
    } else {
      signIn.removeAttribute("hidden");
      pubEdit.setAttribute("hidden", "");
    }
    scriptToggledHidden.add(signIn);
    scriptToggledHidden.add(pubEdit);
    pubEditRevealed = reveal;
  };

  /** Selects all text inside `selector` (or collapses inside it if empty). */
  const selectTarget = (target: "named" | "pub-edit" | "notes", selectAll: boolean): SimElement | null => {
    const el = sim.doc.querySelector(TARGET_SEL[target]);
    if (!el) return null;
    const txt = findTextNode(el);
    const sel = sim.doc.getSelection();
    if (txt) {
      if (selectAll) sel.setBaseAndExtent(txt, 0, txt, txt.nodeValue.length);
      else sel.collapse(txt, txt.nodeValue.length);
    } else {
      sel.collapse(el, 0);
    }
    sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
    return el;
  };

  /** Simulates a clean frame reload from the saved file bytes, carrying EditorState (with history) as frame.ts does. */
  const performReload = () => {
    const savedBytes = yText.toString();
    const carriedJson = sim.page.state.toJSON({ history: historyField });
    const begin = EditorState.fromJSON(carriedJson, { extensions: [history()] }, { history: historyField });
    const realSim = mountSimEditor(savedBytes);
    if (begin.doc.toString() === savedBytes) {
      realSim.page.state = begin;
      const firstU = realSim.page.core.units.find((u) => u.runs.some((r) => r.editable));
      if (firstU) {
        realSim.page.state = realSim.page.state.update({ selection: EditorSelection.cursor(M.textEnd(firstU)) }).state;
        realSim.page.editor!.focus();
      }
    }
    sim = realSim;
    scriptToggledHidden = new WeakSet<object>();
    pubEditRevealed = false;
    bindPageToYjs(sim);
  };

  /** Runs undo or redo via real keydown or beforeinput event, checking Law parts (1), (2), (3). */
  const triggerHistory = (stepIdx: number, kind: "undo" | "redo", via: "keydown" | "beforeinput") => {
    const canBefore = sim.page.hasHistory(kind === "redo");
    const wasReadOnly = sim.page.readOnly;
    const docBefore = sim.page.state.doc.toString();
    const fileBefore = yText.toString();
    const noticesBefore = sim.notices.length;

    let defaultPrevented = false;
    if (via === "keydown") {
      const ev = sim.doc.dispatch({
        type: "keydown",
        target: sim.doc.body,
        cancelable: true,
        key: "z",
        ctrlKey: !isMac,
        metaKey: isMac,
        shiftKey: kind === "redo",
        altKey: false,
      });
      defaultPrevented = ev.defaultPrevented;
    } else {
      const ev = sim.doc.dispatch({
        type: "beforeinput",
        target: sim.doc.body,
        cancelable: true,
        inputType: kind === "undo" ? "historyUndo" : "historyRedo",
        data: null,
        getTargetRanges: () => [],
      });
      defaultPrevented = ev.defaultPrevented;
    }

    if (!defaultPrevented) {
      failures.push({
        step: stepIdx,
        action: `${kind}(${via})`,
        reason: "undo/redo key or beforeinput did not preventDefault — browser native undo can mutate DOM behind the editor",
        detail: { canBefore, wasReadOnly },
      });
    }
    const docAfter = sim.page.state.doc.toString();
    const fileAfter = yText.toString();
    if (canBefore && !wasReadOnly) {
      if (docAfter === docBefore) {
        failures.push({ step: stepIdx, action: `${kind}(${via})`, reason: "available undo/redo did not change editor state" });
      }
      if (fileAfter !== docAfter) {
        failures.push({
          step: stepIdx,
          action: `${kind}(${via})`,
          reason: "undo/redo changed editor state without saving to Yjs file",
          detail: { docLen: docAfter.length, fileLen: fileAfter.length },
        });
      }
      observe("reach", kind === "undo" ? "undo-saved" : "redo-saved");
    } else if (wasReadOnly) {
      if (fileAfter !== fileBefore || docAfter !== docBefore) {
        failures.push({ step: stepIdx, action: `${kind}(${via})`, reason: "undo/redo mutated state or file while read-only" });
      }
      if (sim.notices.length <= noticesBefore) {
        failures.push({
          step: stepIdx,
          action: `${kind}(${via})`,
          reason: "refused undo/redo in read-only/unshown state showed no visible notice",
        });
      } else {
        const msg = sim.notices[sim.notices.length - 1] ?? "";
        if (sim.page.core.unshown && !msg.includes("out of date")) {
          failures.push({
            step: stepIdx,
            action: `${kind}(${via})`,
            reason: "unshown readOnly refusal did not mention out of date",
            detail: { msg },
          });
        }
        observe("reach", "undo-refused-visibly");
      }
    }
  };

  let scriptCounter = 2;

  for (let i = 0; i < plan.actions.length; i++) {
    const a: SyncAction = plan.actions[i]!;
    if (sim.page.readOnly && a.kind !== "undo" && a.kind !== "redo" && a.kind !== "externalScriptSave") {
      // After reload-stop locks readOnly, verify edits don't silently mutate the file!
      const fileBefore = yText.toString();
      selectTarget("notes", false);
      sim.browserInput({ inputType: "insertText", data: "blocked", cancelable: true });
      if (yText.toString() !== fileBefore) {
        failures.push({
          step: i,
          action: "edit-while-stopped",
          reason: "edit mutated saved file while editor was locked after reload-stop",
        });
      }
      continue;
    }

    switch (a.kind) {
      case "scriptRevealPubEdit": {
        revealPubEdit(a.reveal);
        observe("reach", "script-toggled-hidden");
        break;
      }
      case "type": {
        const elBefore = selectTarget(a.target, false);
        if (!elBefore) break;
        const hiddenBefore = elBefore.hasAttribute("hidden");
        const textBefore = elBefore.textContent;
        sim.browserInput({ inputType: "insertText", data: a.text, cancelable: true });
        // Immediate check: same synchronous turn updated DOM & preserved live element node!
        const elAfter = sim.doc.querySelector(TARGET_SEL[a.target]);
        if (elAfter !== elBefore) {
          failures.push({
            step: i,
            action: `type(${a.target})`,
            reason: "typing replaced live DOM element node (flash / lost script state)",
          });
        }
        if (elAfter && elAfter.hasAttribute("hidden") !== hiddenBefore) {
          failures.push({
            step: i,
            action: `type(${a.target})`,
            reason: "typing reset script-toggled hidden attribute",
          });
        }
        if (elAfter && elAfter.textContent === textBefore) {
          failures.push({ step: i, action: `type(${a.target})`, reason: "typing did not update DOM immediately" });
        }
        observe("reach", "immediate-type");
        break;
      }
      case "emptyAndUndo": {
        if (a.target === "pub-edit") revealPubEdit(true);
        const elBefore = selectTarget(a.target, true);
        if (!elBefore || !findTextNode(elBefore)?.nodeValue) break;
        const hiddenBefore = elBefore.hasAttribute("hidden");
        // Separate from any prior same-millisecond delete group (simulating a real user pause / selection move).
        sim.page.state = sim.page.state.update({ selection: sim.page.state.selection, userEvent: "select" }).state;
        const htmlBefore = sim.page.state.doc.toString();
        const sibSel = a.target === "pub-edit" ? 'small[data-link-sub="signin-org"]' : 'small[data-org-sub="on"]';
        const sibEl = sim.doc.querySelector(sibSel);
        // Delete all text in the element (e.g. Backspace over selection)
        sim.browserInput({ inputType: "deleteContentBackward", data: null, cancelable: true });
        if (sibEl) {
          const sibSrc = sim.page.core.mirror?.sourceOf(sibEl as unknown as Node);
          if (!sibSrc || sim.page.core.mirror?.nodeOf(sibSrc) !== (sibEl as unknown as Node)) {
            failures.push({
              step: i,
              action: `emptyAndUndo(${a.target}):sibling`,
              reason: "reconcile dropped live mirror binding of untouched kept-whole sibling",
            });
          }
        }
        const elAfterDel = sim.doc.querySelector(TARGET_SEL[a.target]);
        if (!elAfterDel) {
          failures.push({
            step: i,
            action: `emptyAndUndo(${a.target}):delete`,
            reason: `deleting all text removed semantic element ${TARGET_SEL[a.target]} from DOM`,
          });
          break;
        }
        if (elAfterDel !== elBefore) {
          failures.push({
            step: i,
            action: `emptyAndUndo(${a.target}):delete`,
            reason: `deleting all text replaced live element ${TARGET_SEL[a.target]} (flash)`,
          });
        }
        if (elAfterDel.hasAttribute("hidden") !== hiddenBefore) {
          failures.push({
            step: i,
            action: `emptyAndUndo(${a.target}):delete`,
            reason: `deleting all text reset hidden attribute on ${TARGET_SEL[a.target]}`,
          });
        }
        // Undo (Cmd+Z) must restore the text immediately, save to file, KEEP the exact same live DOM node, and KEEP hidden=false!
        triggerHistory(i, "undo", "keydown");
        const elAfterUndo = sim.doc.querySelector(TARGET_SEL[a.target]);
        if (elAfterUndo !== elBefore) {
          failures.push({
            step: i,
            action: `emptyAndUndo(${a.target}):undo`,
            reason: `undo after emptying ${TARGET_SEL[a.target]} replaced the live DOM element node (flash / lost hidden state)`,
          });
        }
        if (elAfterUndo && elAfterUndo.hasAttribute("hidden") !== hiddenBefore) {
          failures.push({
            step: i,
            action: `emptyAndUndo(${a.target}):undo`,
            reason: `undo after emptying ${TARGET_SEL[a.target]} reset script-toggled hidden=${hiddenBefore} -> ${elAfterUndo.hasAttribute("hidden")}`,
          });
        }
        if (yText.toString() !== htmlBefore) {
          failures.push({
            step: i,
            action: `emptyAndUndo(${a.target}):undo`,
            reason: "undo did not restore the exact previous file contents",
          });
        }
        observe("reach", "empty-and-undo-preserved-node");
        if (a.thenRedo) {
          triggerHistory(i, "redo", "keydown");
          const elAfterRedo = sim.doc.querySelector(TARGET_SEL[a.target]);
          if (elAfterRedo !== elBefore) {
            failures.push({
              step: i,
              action: `emptyAndUndo(${a.target}):redo`,
              reason: `redo replaced live DOM element ${TARGET_SEL[a.target]}`,
            });
          }
          if (elAfterRedo && elAfterRedo.hasAttribute("hidden") !== hiddenBefore) {
            failures.push({
              step: i,
              action: `emptyAndUndo(${a.target}):redo`,
              reason: `redo reset script-toggled hidden on ${TARGET_SEL[a.target]}`,
            });
          }
        }
        break;
      }
      case "undo":
        triggerHistory(i, "undo", a.via);
        break;
      case "redo":
        triggerHistory(i, "redo", a.via);
        break;
      case "externalBodySave": {
        // Whole-file rewrite through bridge-style 3-way rebase into Yjs!
        const base = yText.toString();
        const incoming =
          a.target === "notes"
            ? base.replace(/<p id="notes">[\s\S]*?<\/p>/, `<p id="notes">Saved ${a.token} ${i}</p>`)
            : base.replace(/<span data-org-title="named">[^<]*<\/span>/, `<span data-org-title="named">Replaced ${a.token} ${i}</span>`);
        if (incoming !== base) {
          const pubBefore = sim.doc.querySelector(TARGET_SEL["pub-edit"]);
          const pubHiddenBefore = pubBefore?.hasAttribute("hidden");
          const { changes } = rebaseWithDrops(base, yText.toString(), incoming);
          if (!changes.empty) {
            yDoc.transact(() => applyYjs(yText, changes), REMOTE);
          }
          const pubAfter = sim.doc.querySelector(TARGET_SEL["pub-edit"]);
          if (pubBefore && pubAfter !== pubBefore) {
            failures.push({
              step: i,
              action: "externalBodySave",
              reason: "external edit to another block replaced untouched pub-edit node",
            });
          }
          if (pubBefore && pubAfter && pubAfter.hasAttribute("hidden") !== pubHiddenBefore) {
            failures.push({ step: i, action: "externalBodySave", reason: "external edit to another block reset pub-edit hidden state" });
          }
          observe("reach", a.target === "named-overwrite" ? "external-overwrite" : "external-body-save");
          if (a.target === "named-overwrite" && !sim.page.hasHistory(false)) {
            // Check that pressing Cmd+Z after an external save wiped our edit is prevented AND notifies visibly!
            const noticesBefore = sim.notices.length;
            const ev = sim.doc.dispatch({
              type: "keydown",
              target: sim.doc.body,
              cancelable: true,
              key: "z",
              ctrlKey: true,
              metaKey: true,
              shiftKey: false,
              altKey: false,
            });
            if (!ev.defaultPrevented) {
              failures.push({ step: i, action: "undo-after-overwrite", reason: "Cmd+Z after overwrite did not preventDefault" });
            }
            if (sim.notices.length > noticesBefore) {
              const msg = sim.notices[sim.notices.length - 1] ?? "";
              if (!msg.includes("undo")) failures.push({ step: i, action: "undo-after-overwrite", reason: "wrong undo notice text" });
              observe("reach", "undo-replaced-notified");
            }
          }
        }
        break;
      }
      case "externalScriptSave": {
        const base = yText.toString();
        const incoming = base.replace(/<script>[\s\S]*?<\/script>/, `<script>const ver = ${scriptCounter++};</script>`);
        const reloadsBefore = sim.reloads.length;
        const { changes } = rebaseWithDrops(base, yText.toString(), incoming);
        if (!changes.empty) yDoc.transact(() => applyYjs(yText, changes), REMOTE);
        if (a.mode === "reload") {
          performReload();
          observe("reach", "script-reloaded");
        } else {
          // Simulate frame.ts:keep() when reload-loop guard stops reload!
          sim.page.render();
          if (sim.reloads.length <= reloadsBefore) {
            failures.push({ step: i, action: "externalScriptSave(stop)", reason: "stale script change did not request reload" });
          }
          sim.page.keepAsIs();
          if (!sim.page.readOnly) {
            failures.push({
              step: i,
              action: "externalScriptSave(reload-stopped)",
              reason: "keepAsIs() left unshown editor writable — subsequent edits/undos will silently diverge DOM from file",
            });
          } else {
            observe("reach", "reload-stop-locked");
          }
        }
        break;
      }
      case "crossIslandDelete": {
        const named = sim.doc.querySelector(TARGET_SEL.named);
        const icon = sim.doc.querySelector("#m-org-icon");
        const txt = named ? findTextNode(named) : null;
        if (!txt || !icon) break;
        sim.doc.getSelection().setBaseAndExtent(txt, txt.nodeValue.length, icon, 0);
        const ev = sim.doc.dispatch({
          type: "beforeinput",
          target: sim.doc.body,
          cancelable: true,
          inputType: "deleteContentBackward",
          data: null,
          getTargetRanges: () => [],
        });
        if (!ev.defaultPrevented) {
          failures.push({
            step: i,
            action: "crossIslandDelete",
            reason: "beforeinput on body with cross-island selection (anchor in text, focus in island) was not prevented",
          });
        } else {
          observe("reach", "cross-island-prevented");
        }
        break;
      }
      case "rejectedNativeMutation": {
        // Non-cancelable native mutation on a text node inside a unit where rules() returns null (e.g. non-editable/locked or no-op)
        const notes = sim.doc.querySelector("#notes");
        const txt = notes ? findTextNode(notes) : null;
        if (!notes || !txt) break;
        const unit = sim.page.core.units.find((u) => elOf(sim.page.core, u) === (notes as unknown as Element));
        if (!unit || !unit.runs.length) break;
        // Temporarily mark runs non-editable (e.g. data-erga-noedit block) so rules() returns null on readBack
        const origEditable = unit.runs.map((r) => r.editable);
        for (const r of unit.runs) r.editable = false;
        const domBefore = notes.textContent;
        sim.doc.getSelection().collapse(txt, txt.nodeValue.length);
        sim.browserInput({
          inputType: "insertReplacementText",
          data: "STRAY",
          cancelable: false,
          mutateDom: () => {
            txt.nodeValue = txt.nodeValue + "STRAY";
          },
        });
        unit.runs.forEach((r, idx) => (r.editable = origEditable[idx]!));
        if (notes.textContent !== domBefore) {
          failures.push({
            step: i,
            action: "rejectedNativeMutation",
            reason: "non-cancelable DOM mutation rejected by rules() left DOM diverged from model",
            detail: { dom: notes.textContent, model: domBefore },
          });
        } else {
          observe("reach", "rejected-native-redrawn");
        }
        break;
      }
      case "emptyBlockSync": {
        const stat = sim.doc.querySelector("#stat-text"),
          txt = stat && findTextNode(stat);
        if (!stat || !txt?.nodeValue) break;
        const del = () => sim.browserInput({ inputType: "deleteContentBackward", data: null, cancelable: true });
        const fail = (a: string, r: string) => failures.push({ step: i, action: `emptyBlockSync:${a}`, reason: r });
        sim.doc.getSelection().setBaseAndExtent(txt, 0, txt, txt.nodeValue.length);
        sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
        del();
        const emptyHtml = '<div id="stat-text"><br></div>';
        if (sim.doc.querySelector("#stat-text") !== stat || !stat.querySelector("br") || !yText.toString().includes(emptyHtml)) {
          fail("empty", "empty #stat-text lost node or <br>");
          break;
        }
        del();
        if (sim.doc.querySelector("#stat-text") || yText.toString().includes('id="stat-text"')) {
          fail("delete", "2nd Backspace did not delete #stat-text");
          break;
        }
        triggerHistory(i, "undo", "keydown");
        if (!sim.doc.querySelector("#stat-text")?.querySelector("br") || !yText.toString().includes(emptyHtml)) {
          fail("undo", "undo did not restore empty #stat-text");
        }
        observe("reach", "empty-block-sync");
        break;
      }
      case "boundaryAudit": {
        // 1. External edit on pristine empty history does NOT flag historyReplaced or emit a notice on undo/redo.
        if (i === 0) {
          const base = yText.toString();
          const inc = base.replace("Initial", "Fresh");
          if (inc !== base) {
            const { changes } = rebaseWithDrops(base, yText.toString(), inc);
            if (!changes.empty) yDoc.transact(() => applyYjs(yText, changes), REMOTE);
          }
          const n0 = sim.notices.length;
          if (
            historyReplaced(sim.page.state, false) ||
            historyReplaced(sim.page.state, true) ||
            sim.page.undo() !== false ||
            sim.page.redo() !== false ||
            sim.notices.length !== n0
          ) {
            failures.push({
              step: i,
              action: "boundaryAudit:emptyHistory",
              reason: "external edit on empty history falsely triggered replaced notice",
            });
          }
        }
        // 2. keepAsIs() when !unshown keeps editor writable; plain readOnly distinguishes undo/redo notices and ignores non-history keys.
        sim.page.keepAsIs();
        if (sim.page.readOnly) {
          failures.push({
            step: i,
            action: "boundaryAudit:keepAsIsUpToDate",
            reason: "keepAsIs() locked editor even though page was up to date",
          });
        }
        sim.page.setReadOnly(true);
        const nRo = sim.notices.length;
        sim.doc.dispatch({
          type: "beforeinput",
          target: sim.doc.body,
          cancelable: true,
          inputType: "insertText",
          data: "x",
          getTargetRanges: () => [],
        });
        sim.doc.dispatch({
          type: "keydown",
          target: sim.doc.body,
          cancelable: true,
          key: "a",
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
        });
        if (sim.notices.length !== nRo) {
          failures.push({
            step: i,
            action: "boundaryAudit:roNonHistory",
            reason: "non-history input in readOnly emitted spurious undo/redo notice",
          });
        }
        const evU = sim.doc.dispatch({
          type: "keydown",
          target: sim.doc.body,
          cancelable: true,
          key: "z",
          ctrlKey: !isMac,
          metaKey: isMac,
          shiftKey: false,
          altKey: false,
        });
        const msgU = sim.notices[sim.notices.length - 1] ?? "";
        const evRz = sim.doc.dispatch({
          type: "keydown",
          target: sim.doc.body,
          cancelable: true,
          key: "z",
          ctrlKey: !isMac,
          metaKey: isMac,
          shiftKey: true,
          altKey: false,
        });
        const msgRz = sim.notices[sim.notices.length - 1] ?? "";
        sim.doc.dispatch({
          type: "beforeinput",
          target: sim.doc.body,
          cancelable: true,
          inputType: "historyUndo",
          data: null,
          getTargetRanges: () => [],
        });
        const msgBiU = sim.notices[sim.notices.length - 1] ?? "";
        sim.doc.dispatch({
          type: "beforeinput",
          target: sim.doc.body,
          cancelable: true,
          inputType: "historyRedo",
          data: null,
          getTargetRanges: () => [],
        });
        const msgBiR = sim.notices[sim.notices.length - 1] ?? "";
        if (
          !evU.defaultPrevented ||
          !evRz.defaultPrevented ||
          !msgU.includes("undone") ||
          !msgRz.includes("redone") ||
          !msgBiU.includes("undone") ||
          !msgBiR.includes("redone")
        ) {
          failures.push({
            step: i,
            action: "boundaryAudit:roUndoRedo",
            reason: "readOnly undo/redo shortcuts did not refuse with accurate undo/redo notice",
            detail: { msgU, msgRz, msgBiU, msgBiR },
          });
        }
        sim.page.setReadOnly(false);
        sim.page.core.leftText = false;
        sim.page.editor!.focus();

        // 3. External edit to another block keeps done/undone non-dropped; overwritten redo branch emits "redo" replaced notice.
        const namedForRedo = selectTarget("named", true);
        if (namedForRedo && !findTextNode(namedForRedo)?.nodeValue) {
          sim.browserInput({ inputType: "insertText", data: "RedoTarget", cancelable: true });
          selectTarget("named", true);
        }
        sim.page.state = sim.page.state.update({ annotations: isolateHistory.of("full") }).state;
        sim.browserInput({ inputType: "deleteContentBackward", data: null, cancelable: true });
        const bOther = yText.toString();
        const iOther = bOther.replace("Fresh", "Other");
        if (iOther !== bOther) {
          const { changes } = rebaseWithDrops(bOther, yText.toString(), iOther);
          if (!changes.empty) yDoc.transact(() => applyYjs(yText, changes), REMOTE);
        }
        if (historyReplaced(sim.page.state, false) || historyReplaced(sim.page.state, true)) {
          failures.push({
            step: i,
            action: "boundaryAudit:nonOverlappingExternal",
            reason: "non-overlapping external edit flagged historyReplaced",
          });
        }
        if (sim.page.undo() !== true) failures.push({ step: i, action: "boundaryAudit:undoReturn", reason: "undo() did not return true" });
        if (sim.page.redo() !== true) failures.push({ step: i, action: "boundaryAudit:redoReturn", reason: "redo() did not return true" });
        if (sim.page.undo() !== true)
          failures.push({ step: i, action: "boundaryAudit:undoReturn2", reason: "second undo() did not return true" });
        const baseRedo = yText.toString();
        const curNamed = baseRedo.match(/<span data-org-title="named">([^<]*)<\/span>/)?.[1] ?? "";
        const nextNamed = curNamed.startsWith("@") ? `#${i}#` : `@${i}@`;
        const incRedo = baseRedo.replace(/<span data-org-title="named">[^<]*<\/span>/, `<span data-org-title="named">${nextNamed}</span>`);
        if (incRedo !== baseRedo) {
          const { changes } = rebaseWithDrops(baseRedo, yText.toString(), incRedo);
          if (!changes.empty) yDoc.transact(() => applyYjs(yText, changes), REMOTE);
        }
        const nRedo = sim.notices.length;
        const redoOk = sim.page.redo();
        const redoMsg = sim.notices[sim.notices.length - 1] ?? "";
        if (redoOk !== false || !historyReplaced(sim.page.state, true) || sim.notices.length <= nRedo || !redoMsg.includes("redo")) {
          failures.push({
            step: i,
            action: "boundaryAudit:redoReplaced",
            reason: "overwritten redo branch did not notify visibly",
            detail: { redoOk, redoMsg },
          });
        }

        // 4. removableInline (plain <em> removed & unbound vs bare <span> kept vs <small id="keep-tag"> kept) + posFromDOM checks.
        const notesEl = sim.doc.querySelector("#notes");
        const emEl = notesEl?.querySelector("em");
        const spanEl = notesEl?.querySelector("span");
        const keepEl = notesEl?.querySelector("#keep-tag");
        const brEl = notesEl?.querySelector("br");
        if (notesEl && emEl && spanEl && keepEl && brEl) {
          const spanTxt = findTextNode(spanEl);
          if (spanTxt) {
            sim.doc.getSelection().setBaseAndExtent(spanTxt, 0, spanTxt, spanTxt.nodeValue.length);
            sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
            sim.browserInput({ inputType: "deleteContentBackward", data: null, cancelable: true });
            if (notesEl.querySelector("span") !== spanEl) {
              failures.push({
                step: i,
                action: "boundaryAudit:bareSpanKept",
                reason: "emptied bare <span> (not a FORMAT_TAG) was removed",
              });
            }
          }
          const emTxt = findTextNode(emEl);
          if (emTxt) {
            sim.doc.getSelection().setBaseAndExtent(emTxt, 0, emTxt, emTxt.nodeValue.length);
            sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
            sim.browserInput({ inputType: "deleteContentBackward", data: null, cancelable: true });
            if (notesEl.querySelector("em") || sim.page.core.mirror?.sourceOf(emEl as unknown as Node)) {
              failures.push({
                step: i,
                action: "boundaryAudit:plainEmRemoved",
                reason: "emptied plain <em> was not removed or stayed bound in mirror",
              });
            }
          }
          const keepTxt = findTextNode(keepEl);
          if (keepTxt) {
            const keepSrcBefore = sim.page.core.mirror?.sourceOf(keepEl as unknown as Node);
            const pNonEmptyInline = posFromDOM(sim.page.core, keepEl as unknown as Node, keepEl.childNodes.length);
            if (keepSrcBefore?.kind === "element" && pNonEmptyInline === keepSrcBefore.openTo) {
              failures.push({
                step: i,
                action: "boundaryAudit:posNonEmptyInline",
                reason: "posFromDOM treated non-empty inline element as empty",
              });
            }
            sim.doc.getSelection().setBaseAndExtent(keepTxt, 0, keepTxt, keepTxt.nodeValue.length);
            sim.doc.dispatch({ type: "selectionchange", target: sim.doc.body, cancelable: false });
            sim.browserInput({ inputType: "deleteContentBackward", data: null, cancelable: true });
            if (notesEl.querySelector("#keep-tag") !== keepEl) {
              failures.push({
                step: i,
                action: "boundaryAudit:idSmallKept",
                reason: "emptied <small id=keep-tag> was removed or replaced",
              });
            }
            const keepSrc = sim.page.core.mirror?.sourceOf(keepEl as unknown as Node);
            const notesSrc = sim.page.core.mirror?.sourceOf(notesEl as unknown as Node);
            const brSrc = sim.page.core.mirror?.sourceOf(brEl as unknown as Node);
            const pEmpty = posFromDOM(sim.page.core, keepEl as unknown as Node, 0);
            const pNonEmpty = posFromDOM(sim.page.core, notesEl as unknown as Node, notesEl.childNodes.length);
            const pBr = posFromDOM(sim.page.core, brEl as unknown as Node, 0);
            if (!keepSrc || keepSrc.kind !== "element" || pEmpty !== keepSrc.openTo) {
              failures.push({ step: i, action: "boundaryAudit:posEmpty", reason: "posFromDOM failed on empty bound inline element" });
            }
            if (notesSrc?.kind === "element" && pNonEmpty === notesSrc.openTo) {
              failures.push({ step: i, action: "boundaryAudit:posNonEmpty", reason: "posFromDOM treated non-empty element as empty" });
            }
            if (brSrc?.kind === "element" && pBr === brSrc.openTo) {
              failures.push({
                step: i,
                action: "boundaryAudit:posBr",
                reason: "posFromDOM treated self-closing <br> as open inline element",
              });
            }
          }
          // 5. Accepted non-cancelable readBack preserves sibling #keep-tag node without redundant redraw.
          const firstTxt = findTextNode(notesEl);
          if (firstTxt) {
            sim.doc.getSelection().collapse(firstTxt, firstTxt.nodeValue.length);
            sim.browserInput({
              inputType: "insertReplacementText",
              data: "!",
              cancelable: false,
              mutateDom: () => {
                firstTxt.nodeValue = firstTxt.nodeValue + "!";
              },
            });
            if (notesEl.querySelector("#keep-tag") !== keepEl) {
              failures.push({
                step: i,
                action: "boundaryAudit:acceptedReadBack",
                reason: "accepted readBack unnecessarily redrew sibling element",
              });
            }
          }
          // 6. Corrupted DOM text node inside #notes heals via shows()+redraw() on next textChanges edit.
          const stray = sim.doc.createTextNode("STRAY");
          notesEl.appendChild(stray);
          const bHeal = yText.toString();
          const iHeal = bHeal.replace("note.", "healed.");
          if (iHeal !== bHeal) {
            const { changes } = rebaseWithDrops(bHeal, yText.toString(), iHeal);
            if (!changes.empty) yDoc.transact(() => applyYjs(yText, changes), REMOTE);
          }
          if (notesEl.textContent.includes("STRAY")) {
            failures.push({
              step: i,
              action: "boundaryAudit:textChangesHeal",
              reason: "textChanges did not heal drifted unit DOM via shows()+redraw()",
            });
          }
        }
        // 7. OPAQUE <title> updated inside a <head> region reconcile does not duplicate old title text.
        const bHead = yText.toString();
        if (bHead.includes("<title>Initial Title</title>")) {
          const iHead = bHead.replace(
            "<title>Initial Title</title>",
            '<title>Updated Title</title><meta name="description" content="desc">'
          );
          const { changes } = rebaseWithDrops(bHead, yText.toString(), iHead);
          if (!changes.empty) yDoc.transact(() => applyYjs(yText, changes), REMOTE);
          const liveTitle = sim.doc.querySelector("title");
          if (liveTitle && liveTitle.textContent !== "Updated Title") {
            failures.push({
              step: i,
              action: "boundaryAudit:opaqueTitleHeadReconcile",
              reason: "updating <title> in <head> region reconcile duplicated or corrupted title text",
              detail: { actual: liveTitle.textContent },
            });
          }
        }
        // 8. Deleting the only text block inside a container marks it contenteditable=false, and undo clears that island mark.
        const statBox = sim.doc.querySelector("#stat-box");
        const statText = sim.doc.querySelector("#stat-text");
        if (statBox && statText) {
          const bStat = yText.toString();
          const iStat = bStat.replace('<div id="stat-text">Count</div>', "");
          if (iStat !== bStat) {
            const { changes } = rebaseWithDrops(bStat, yText.toString(), iStat);
            if (!changes.empty) yDoc.transact(() => applyYjs(yText, changes), REMOTE);
            const rStat = yText.toString().replace('<section id="stat-box">', '<section id="stat-box"><div id="stat-text">Count</div>');
            const { changes: restoreChanges } = rebaseWithDrops(yText.toString(), yText.toString(), rStat);
            if (!restoreChanges.empty) yDoc.transact(() => applyYjs(yText, restoreChanges), REMOTE);
            if (statBox.getAttribute("contenteditable") === "false") {
              failures.push({
                step: i,
                action: "boundaryAudit:unmarkIslandOnRestore",
                reason: "reused container kept stale editor-set contenteditable=false after text block was restored",
              });
            }
          }
        }
        observe("reach", "boundary-audit");
        break;
      }
    }

    // Settled invariant check after every step (whenever page is upToDate / not stopped-unshown):
    if (!sim.page.core.unshown) {
      const stateStr = sim.page.state.doc.toString();
      const fileStr = yText.toString();
      if (stateStr !== fileStr) {
        failures.push({
          step: i,
          action: a.kind,
          reason: "editor model state diverged from Yjs saved file",
          detail: { stateLen: stateStr.length, fileLen: fileStr.length },
        });
      }
      const domDiff = domDiffAgainstFresh(sim.doc, fileStr, sim.page, scriptToggledHidden);
      if (domDiff) {
        failures.push({
          step: i,
          action: a.kind,
          reason: `live DOM diverged from independent fresh render of saved file: ${domDiff}`,
        });
      }
      for (const u of sim.page.core.units) {
        const el = elOf(sim.page.core, u);
        if (el && !shows(sim.page.core, u, el)) {
          failures.push({ step: i, action: a.kind, reason: `unit ${u.id} shows() returned false after ${a.kind}` });
        }
      }
      if (pubEditRevealed) {
        const pub = sim.doc.querySelector(TARGET_SEL["pub-edit"]);
        if (!pub || pub.hasAttribute("hidden")) {
          failures.push({
            step: i,
            action: a.kind,
            reason: "script-revealed pub-edit disappeared (hidden restored) while still in revealed state",
          });
        }
      }
    }
  }

  const finalMatched =
    failures.length === 0 &&
    (sim.page.core.unshown
      ? sim.page.readOnly
      : sim.page.state.doc.toString() === yText.toString() &&
        domDiffAgainstFresh(sim.doc, yText.toString(), sim.page, scriptToggledHidden) === null);

  observe("out", { failures, totalSteps: plan.actions.length, finalMatched } satisfies SyncObservation);
}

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
      "After any sequence of edits, undos, redos, script-toggled hidden attributes, browser native/cross-island inputs, and outside whole-file saves, each accepted change updates the rendered DOM immediately without replacing untouched or open-tag-untouched nodes, settles to match an independent fresh render of the saved file bytes, and every undo or redo is either saved or refused visibly.",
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
    "script-reloaded",
    "reload-stop-locked",
    "undo-refused-visibly",
    "undo-replaced-notified",
    "cross-island-prevented",
    "rejected-native-redrawn",
    "empty-block-sync",
    "boundary-audit",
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
        name: "boundary-guards-and-healing",
        enters: ["empty-block-sync", "boundary-audit"],
        build: (): SyncHistory => ({
          actions: [{ kind: "boundaryAudit" }, { kind: "emptyBlockSync" }],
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
