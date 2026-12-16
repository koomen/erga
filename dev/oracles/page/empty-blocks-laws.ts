// Erga Oracle for Empty-Block View/File Coherence, Caret Mapping, Focus Recovery, and Click-Near Behavior
// (`page-runtime/room/core.ts`, `page-runtime/room/render.ts`, `templates/shared/text/ui/input.ts`).
//
// Law: For every block kind (paragraph, heading, list item, table cell, code block, card div/span),
// deleting all text keeps the empty block with `<br>` in BOTH the live DOM and the saved HTML file
// (live DOM == fresh parse of saved file), maps DOM <-> source caret positions consistently to `br.from`,
// preserves the empty block across focus-away and full save+reload, reclaims focus and caret when clicking
// on or near the empty block (including after Escape/focusout/unfocused window and inside styled cards),
// deletes the empty block from both DOM and file on a second Backspace, and restores both cleanly on Undo.
import { Arbitrary, Schema } from "effect";
import { placeholderBr } from "../../../contracts/page/source.ts";
import * as M from "../../../shared/manuscript.ts";
import { domAtPos, elOf, inText, posFromDOM, posNear, shows } from "../../../page-runtime/room/core.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";
import { mountSimEditor, type MountedSim, type SimElement, SimText } from "./input-sim.ts";

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) };
}

/** Semantic structural fingerprint of body content (ignoring editor-owned data-erga-* / erga-* classes). */
function bodyStructure(el: SimElement): string {
  const out: string[] = [];
  const walk = (n: SimElement) => {
    const cls = [...n.classList.set]
      .filter((c) => !c.startsWith("erga-"))
      .sort()
      .join(" ");
    const id = n.getAttribute("id") ?? "";
    out.push(`<${n.localName}${id ? `#${id}` : ""}${cls ? `.${cls}` : ""}>`);
    for (const c of n.childNodes) {
      if (c instanceof SimText) {
        const t = c.nodeValue.replace(/\u00a0/g, " ");
        if (t.trim()) out.push(JSON.stringify(t.trim()));
      } else if (c.nodeType === 1) {
        const ce = c as SimElement;
        if (ce.localName.startsWith("erga-") || ce.hasAttribute("data-erga")) continue;
        walk(ce);
      }
    }
    out.push(`</${n.localName}>`);
  };
  walk(el);
  return out.join("");
}

/** Checks that the live DOM matches a fresh independent parse of the saved HTML file and no unit is locked. */
function renderedMatchesFile(sim: MountedSim): boolean {
  const saved = sim.page.state.doc.toString();
  const fresh = mountSimEditor(saved);
  const domSame = bodyStructure(sim.doc.body) === bodyStructure(fresh.doc.body);
  const noneLocked = sim.doc.querySelectorAll(".erga-locked").length === 0;
  const allShow = sim.page.core.units.every((u) => {
    const el = elOf(sim.page.core, u);
    return !!el && shows(sim.page.core, u, el as unknown as Element);
  });
  return domSame && noneLocked && allShow;
}

const PageBlockSchema = Schema.Literals([
  "p",
  "h2",
  "li",
  "td",
  "pre-code",
  "card-div",
  "card-inner-span",
  "card-badge-span",
  "card-row-btn",
]);
type PageBlock = typeof PageBlockSchema.Type;

const FocusAwaySchema = Schema.Literals(["escape", "input-blur", "window-blur", "other-block"]);

const PageEmptyHistorySchema = Schema.Struct({
  block: PageBlockSchema,
  focusAway: FocusAwaySchema,
  retype: Schema.Literals(["Back", "Ok"]),
});
type PageEmptyHistory = typeof PageEmptyHistorySchema.Type;

const DOC_HTML =
  "<!doctype html><html><body>" +
  '<p id="lead">Lead</p>' +
  '<p id="t-p">Para</p>' +
  '<h2 id="t-h2">Heading</h2>' +
  '<ul><li id="l0">First</li><li id="t-li">Item</li></ul>' +
  '<table><tr><td id="c0">Left</td><td id="t-td">Cell</td></tr></table>' +
  '<pre id="t-pre"><code>code</code></pre>' +
  '<div id="card" class="card">' +
  '<div id="t-div" class="card-title">Title</div>' +
  '<div id="t-inspan" class="row"><span class="title">SpanTitle</span></div>' +
  '<span id="t-badge" class="badge">Badge</span>' +
  '<div id="t-rowbtn" class="row"><span class="badge">Tag</span><button id="row-btn">Act</button></div>' +
  '<p id="card-far">Far</p>' +
  '<button id="card-btn">Go</button>' +
  "</div>" +
  '<div id="board" class="board"><p id="board-p">Board</p></div>' +
  '<input id="other-input" value="x">' +
  "</body></html>";

const TARGET_ID: Record<PageBlock, string> = {
  p: "t-p",
  h2: "t-h2",
  li: "t-li",
  td: "t-td",
  "pre-code": "t-pre",
  "card-div": "t-div",
  "card-inner-span": "t-inspan",
  "card-badge-span": "t-badge",
  "card-row-btn": "t-rowbtn",
};

function applyLayout(sim: MountedSim): void {
  const card = sim.doc.querySelector("#card");
  if (card) {
    card.rect = rect(40, 260, 400, 220);
    card.computedStyle = { backgroundColor: "rgb(255, 255, 255)", borderStyle: "solid" };
  }
  const board = sim.doc.querySelector("#board");
  if (board) {
    board.rect = rect(40, 500, 400, 100);
    board.computedStyle = { cursor: "grab" };
  }
  const boxes: [string, DOMRect][] = [
    ["#lead", rect(60, 20, 300, 24)],
    ["#t-p", rect(60, 60, 300, 24)],
    ["#t-h2", rect(60, 100, 300, 32)],
    ["#l0", rect(80, 140, 280, 24)],
    ["#t-li", rect(80, 170, 280, 24)],
    ["#c0", rect(60, 200, 140, 24)],
    ["#t-td", rect(200, 200, 140, 24)],
    ["#t-pre", rect(60, 230, 300, 24)],
    ["#t-div", rect(60, 280, 300, 24)],
    ["#t-inspan", rect(60, 320, 300, 24)],
    // Inline empty <span> may have 0px width and full line height.
    ["#t-badge", rect(60, 360, 0, 22)],
    ["#t-rowbtn", rect(60, 390, 300, 24)],
    ["#card-far", rect(60, 440, 300, 24)],
    ["#board-p", rect(60, 520, 300, 24)],
  ];
  for (const [sel, r] of boxes) {
    const el = sim.doc.querySelector(sel);
    if (el) el.rect = r;
  }
}

// A click beside a line starts at its edge. While pressed the selection follows the
// pointer, even backwards. Losing the button or window ends it just like releasing.
function dragFromMargin() {
  const html = '<body><p id="line">Alpha</p><p id="next">Beta</p></body>';
  const { doc, win, page } = mountSimEditor(html);
  const line = doc.querySelector("#line")!,
    next = doc.querySelector("#next")!;
  line.rect = rect(60, 20, 50, 24);
  next.rect = rect(60, 60, 40, 24);
  Object.assign(doc, {
    caretRangeFromPoint: (x: number, y: number) =>
      x <= 60 || x >= 110 ? null : { startContainer: (y < 50 ? line : next).firstChild, startOffset: Math.round((x - 60) / 10) },
  });
  const down = (x: number, target = doc.body) =>
    doc.dispatch({ type: "mousedown", target, button: 0, detail: 1, clientX: x, clientY: 30, cancelable: true });
  const move = (x: number, y: number, buttons = 1) => {
    const event = {
      type: "mousemove",
      target: x < 60 ? doc.body : y < 50 ? line : next,
      clientX: x,
      clientY: y,
      buttons,
      cancelable: true,
    };
    doc.dispatch(event);
  };
  const at = (anchor: number, head: number) => {
    const sel = page.state.selection.main;
    return sel.anchor === anchor && sel.head === head;
  };
  const a = html.indexOf("Alpha"),
    b = html.indexOf("Beta");
  down(20);
  move(80, 30);
  if (!at(a, a + 2)) return false;
  move(70, 70);
  if (!at(a, b + 1)) return false;
  move(20, 70);
  if (!at(a, b)) return false;
  doc.dispatch({ type: "mouseup", target: next, button: 0, cancelable: true });
  move(90, 30);
  if (!at(a, b)) return false;
  down(150);
  move(80, 30);
  if (!at(a + 5, a + 2)) return false;
  move(70, 30, 0);
  move(90, 30);
  if (!at(a + 5, a + 2)) return false;
  down(150);
  win.dispatchEvent({ type: "blur" });
  move(80, 30);
  if (!at(a + 5, a + 5)) return false;
  down(20);
  down(80, line);
  move(90, 30);
  if (!at(a, a)) return false;
  for (const mode of ["readOnly", "rendering", "composing", "outside"]) {
    down(20);
    if (mode === "readOnly") page.core.readOnly = true;
    if (mode === "rendering") page.core.rendering = true;
    if (mode === "composing") page.core.composing = { el: null, phase: "draft" };
    if (mode === "outside") doc.activeElement = line;
    move(90, 30);
    page.core.readOnly = page.core.rendering = false;
    page.core.composing = null;
    doc.activeElement = doc.body;
    move(80, 30);
    if (!at(a, a)) return false;
  }
  // A board may have taken the press to pan, before the editor hears it.
  const pan = { type: "mousedown", target: doc.body, button: 0, detail: 1, clientX: 150, clientY: 30, defaultPrevented: true };
  doc.dispatchEvent(pan);
  move(90, 30);
  if (!at(a, a)) return false;
  Object.assign(doc, {
    caretRangeFromPoint: undefined,
    caretPositionFromPoint: (x: number) => ({ offsetNode: line.firstChild, offset: Math.round((x - 60) / 10) }),
  });
  down(150);
  move(80, 30);
  return at(a + 5, a + 2) && page.state.doc.toString() === html;
}

/**
 * The window takes the focus with a press on the text: the model's selection (the one from before a reload) is not
 * written over the caret that the press puts. With no press, and after its release, it is.
 */
function pressPutsItsCaret() {
  const html = '<body><p id="line">Alpha</p><p id="next">Beta</p></body>';
  const { doc, win, page } = mountSimEditor(html);
  const line = doc.querySelector("#line")!,
    next = doc.querySelector("#next")!,
    b = html.indexOf("Beta"),
    sel = doc.getSelection();
  const written = () => sel.anchorNode === next.firstChild && sel.focusNode === next.firstChild && sel.focusOffset === 4;
  page.core.state = page.core.state.update({ selection: { anchor: b, head: b + 4 } }).state;
  sel.removeAllRanges();
  win.dispatchEvent({ type: "focus" });
  if (!written()) return false;
  sel.removeAllRanges();
  doc.dispatch({ type: "mousedown", target: line, button: 0, detail: 1, clientX: 80, clientY: 30, cancelable: true });
  win.dispatchEvent({ type: "focus" });
  if (sel.rangeCount) return false;
  doc.dispatch({ type: "mouseup", target: line, button: 0, cancelable: true });
  win.dispatchEvent({ type: "focus" });
  return written();
}

interface PageEmptyObs {
  readonly marginDrag: boolean;
  readonly pressPutsItsCaret: boolean;
  readonly emptiedDomMatchesFile: boolean;
  readonly hasBrInDomAndFile: boolean;
  readonly hasEmptyClass: boolean;
  readonly domPosRoundTrips: boolean;
  readonly posAfterBrMapsToBeforeBr: boolean;
  readonly posNearMapsToBr: boolean;
  readonly staysAfterFocusAway: boolean;
  readonly roundTripsReload: boolean;
  readonly clickNearReclaimsFocusAndCaret: boolean;
  readonly retypeWorksAfterClickNear: boolean;
  readonly cardFarAndControlsIgnored: boolean;
  readonly doubleBackspaceAndUndoCoherent: boolean;
  readonly noFlashOrReload: boolean;
  readonly detail?: Record<string, unknown>;
}

defineOracle<PageEmptyHistory, PageEmptyHistory, { ok: true }>({
  id: "page.empty-blocks-view-file-and-click",
  owns: [
    "page-runtime/room/core.ts",
    "page-runtime/room/render.ts",
    "templates/shared/text/ui/input.ts",
    "templates/shared/text/ui/space.ts",
  ],
  law: {
    id: "PAGE.EMPTY_BLOCKS_RENDER_EQUALS_FILE_AND_CLICK_RECLAIMS_CARET",
    statement:
      "Emptying any block keeps the empty block with <br> identically in live DOM and saved file, round-trips DOM<->source caret positions before <br>, survives focus loss and save+reload, reclaims focus and caret when clicking near the empty block (including after Escape/focusout/unfocused window and inside styled cards without hijacking controls or distant card clicks), and keeps live DOM == file across second-Backspace deletion and Undo. Dragging from either margin selects from the edge until release, a lost button or blur. As the window takes the focus, the text takes it back with the model's selection, but never during a press on the text, which puts its own caret.",
    authority:
      "page-runtime/room/core.ts, page-runtime/room/render.ts, templates/shared/text/ui/input.ts, templates/shared/text/ui/space.ts",
  },
  arbitrary: Arbitrary.schema(PageEmptyHistorySchema),
  states: ["focus-escape", "focus-input-blur", "focus-window-blur", "focus-other-block", "styled-card-click"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 32,
    constructed: [
      { name: "h2-escape", enters: ["focus-escape"], build: () => ({ block: "h2", focusAway: "escape", retype: "Back" }) },
      { name: "p-input-blur", enters: ["focus-input-blur"], build: () => ({ block: "p", focusAway: "input-blur", retype: "Ok" }) },
      {
        name: "pre-window-blur",
        enters: ["focus-window-blur"],
        build: () => ({ block: "pre-code", focusAway: "window-blur", retype: "Ok" }),
      },
      { name: "td-other-block", enters: ["focus-other-block"], build: () => ({ block: "td", focusAway: "other-block", retype: "Ok" }) },
      {
        name: "card-div-escape",
        enters: ["styled-card-click", "focus-escape"],
        build: () => ({ block: "card-div", focusAway: "escape", retype: "Back" }),
      },
      {
        name: "card-badge-window-blur",
        enters: ["styled-card-click", "focus-window-blur"],
        build: () => ({ block: "card-badge-span", focusAway: "window-blur", retype: "Ok" }),
      },
    ],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        const sim = mountSimEditor(DOC_HTML);
        applyLayout(sim);
        const id = TARGET_ID[h.block];
        const findUnit = (s: MountedSim) =>
          s.page.core.units.find((u) => (elOf(s.page.core, u) as unknown as SimElement | undefined)?.getAttribute("id") === id);

        const u0 = findUnit(sim)!;
        const elBefore = sim.doc.querySelector(`#${id}`)!;
        const leadBefore = sim.doc.querySelector("#lead")!;
        // Select all text in target block and press Backspace through the real editor.
        sim.page.host.dispatch({ selection: { anchor: M.textStart(u0), head: M.textEnd(u0) }, userEvent: "select" });
        sim.page.editor!.deleteChar(false);

        const uEmpty = findUnit(sim);
        const elEmpty = (uEmpty ? elOf(sim.page.core, uEmpty) : undefined) as unknown as SimElement | undefined;
        const keptElOnEmpty = elEmpty === elBefore;
        const savedEmpty = sim.page.state.doc.toString();
        const ph = uEmpty ? placeholderBr(savedEmpty, uEmpty) : null;

        const emptiedDomMatchesFile = renderedMatchesFile(sim);
        const hasBrInDomAndFile = !!ph && !!elEmpty?.querySelector("br");
        const hasEmptyClass = !!elEmpty?.classList.contains("erga-empty");

        // DOM <-> source caret mapping for empty blocks (including <code>/<span class="title"> and offset after <br>).
        const domPt = ph ? domAtPos(sim.page.core, ph.from) : null;
        const brDom = elEmpty?.querySelector("br") ?? null;
        const domAtBr =
          !!domPt &&
          !!brDom &&
          domPt.node === (brDom.parentNode as unknown as Node) &&
          domPt.offset === brDom.parentNode!.childNodes.indexOf(brDom);
        const rtPos = domPt ? posFromDOM(sim.page.core, domPt.node, domPt.offset) : null;
        const domPosRoundTrips = domAtBr && !!ph && rtPos === ph.from && sim.page.state.selection.main.head === ph.from;
        const afterBrPos = brDom?.parentNode
          ? posFromDOM(sim.page.core, brDom.parentNode as unknown as Node, brDom.parentNode.childNodes.indexOf(brDom) + 1)
          : null;
        const posAfterBrMapsToBeforeBr = !!ph && afterBrPos === ph.from;

        // posNear from right before the empty element snaps to br.from.
        const parentEl = elEmpty?.parentElement ?? null;
        const idxInParent = parentEl && elEmpty ? parentEl.childNodes.indexOf(elEmpty) : -1;
        const nearPos = parentEl && idxInParent >= 0 ? posNear(sim.page.core, parentEl as unknown as Node, idxInParent, true) : null;
        const posNearMapsToBr = !!ph && nearPos === ph.from;

        // Move focus away via the chosen path.
        if (h.focusAway === "escape") {
          sim.page.editor!.leaveText();
          observe("reach", "focus-escape");
        } else if (h.focusAway === "input-blur") {
          const inp = sim.doc.querySelector("#other-input")!;
          inp.focus();
          sim.page.host.editable(false);
          observe("reach", "focus-input-blur");
        } else if (h.focusAway === "window-blur") {
          sim.doc.setFocused(false);
          observe("reach", "focus-window-blur");
        } else {
          const lead = sim.page.core.units[0]!;
          sim.page.host.dispatch({ selection: { anchor: M.textEnd(lead) }, userEvent: "select" });
          observe("reach", "focus-other-block");
        }

        const staysAfterFocusAway =
          sim.page.state.doc.toString() === savedEmpty &&
          renderedMatchesFile(sim) &&
          !!sim.doc.querySelector(`#${id}`)?.querySelector("br");

        // Full save + reload: mounting a fresh editor on the saved HTML keeps the empty block identical.
        const reloaded = mountSimEditor(savedEmpty);
        const reUnit = findUnit(reloaded);
        const reEl = (reUnit ? elOf(reloaded.page.core, reUnit) : undefined) as unknown as SimElement | undefined;
        const roundTripsReload =
          !!reUnit &&
          !!placeholderBr(savedEmpty, reUnit) &&
          !!reEl?.querySelector("br") &&
          reEl.classList.contains("erga-empty") &&
          !reEl.classList.contains("erga-locked");

        // Click near the empty block (margin in body, or card padding for card blocks) -> reclaims focus & caret!
        const inCard = h.block.startsWith("card-");
        if (inCard) observe("reach", "styled-card-click");
        const clickTarget = inCard ? sim.doc.querySelector("#card")! : sim.doc.body;
        const box = elEmpty!.getBoundingClientRect();
        const clickX = box.right + 16;
        const clickY = box.top + 8;
        const ev = sim.doc.dispatch({
          type: "mousedown",
          target: clickTarget,
          button: 0,
          detail: 1,
          clientX: clickX,
          clientY: clickY,
          cancelable: true,
        });
        const clickNearReclaimsFocusAndCaret =
          ev.defaultPrevented &&
          sim.doc.hasFocus() &&
          inText(sim.page.core) &&
          !sim.page.core.leftText &&
          !!ph &&
          sim.page.state.selection.main.head === ph.from;

        // Controls (button), grab-cursor board, and distant card padding must NOT hijack clicks.
        const selBeforeNoop = sim.page.state.selection.main.head;
        const btnEv = sim.doc.dispatch({
          type: "mousedown",
          target: sim.doc.querySelector("#card-btn")!,
          button: 0,
          detail: 1,
          clientX: 80,
          clientY: 460,
          cancelable: true,
        });
        const boardEv = sim.doc.dispatch({
          type: "mousedown",
          target: sim.doc.querySelector("#board")!,
          button: 0,
          detail: 1,
          clientX: 400,
          clientY: 530,
          cancelable: true,
        });
        const cardFarEv = sim.doc.dispatch({
          type: "mousedown",
          target: sim.doc.querySelector("#card")!,
          button: 0,
          detail: 1,
          clientX: 400,
          clientY: 440,
          cancelable: true,
        });
        const cardFarAndControlsIgnored =
          !btnEv.defaultPrevented &&
          !boardEv.defaultPrevented &&
          !cardFarEv.defaultPrevented &&
          sim.page.state.selection.main.head === selBeforeNoop;

        // Typing into the empty block after click-near drops <br> and writes text coherently, then Undo returns to empty.
        sim.page.editor!.insertText(h.retype, null, "input.type");
        const typedEl = sim.doc.querySelector(`#${id}`);
        const keptElOnRetype = typedEl === elBefore;
        const typedUnit = findUnit(sim);
        const typedEditable = typedUnit
          ? typedUnit.runs
              .filter((r) => r.editable)
              .map((r) => r.text)
              .join("")
              .trim()
          : "";
        const retypeWorksAfterClickNear =
          !!typedEl && typedEditable === h.retype && !typedEl.querySelector("br") && renderedMatchesFile(sim);

        // Undo back to empty, then Backspace again (deletes removable block, keeps table cell / button-holding row), then Undo back to empty.
        sim.page.editor!.undo();
        const keptElOnUndo = sim.doc.querySelector(`#${id}`) === elBefore;
        const backToEmpty = sim.page.state.doc.toString() === savedEmpty && renderedMatchesFile(sim);
        sim.page.editor!.deleteChar(false);
        const afterSecondBs = renderedMatchesFile(sim);
        const keptOnSecondBs = h.block === "td" || h.block === "card-row-btn";
        const deletedAsExpected = keptOnSecondBs ? !!sim.doc.querySelector(`#${id}`) : !sim.doc.querySelector(`#${id}`);
        if (!keptOnSecondBs) sim.page.editor!.undo();
        const undoRestored =
          keptOnSecondBs ||
          (sim.page.state.doc.toString() === savedEmpty &&
            renderedMatchesFile(sim) &&
            !!sim.doc.querySelector(`#${id}`)?.querySelector("br"));
        const doubleBackspaceAndUndoCoherent = backToEmpty && afterSecondBs && deletedAsExpected && undoRestored;
        // `table` is in mirror.ts's WHOLE set (rebuilt in place synchronously with zero page reloads); every other
        // block preserves its exact DOM element identity across empty, retype, and undo, and siblings never rebuild.
        const noFlashOrReload =
          sim.reloads.length === 0 &&
          sim.doc.querySelector("#lead") === leadBefore &&
          (h.block === "td" || (keptElOnEmpty && keptElOnRetype && keptElOnUndo));

        observe("out", {
          marginDrag: dragFromMargin(),
          pressPutsItsCaret: pressPutsItsCaret(),
          emptiedDomMatchesFile,
          hasBrInDomAndFile,
          hasEmptyClass,
          domPosRoundTrips,
          posAfterBrMapsToBeforeBr,
          posNearMapsToBr,
          staysAfterFocusAway,
          roundTripsReload,
          clickNearReclaimsFocusAndCaret,
          retypeWorksAfterClickNear,
          cardFarAndControlsIgnored,
          doubleBackspaceAndUndoCoherent,
          noFlashOrReload,
          detail: {
            block: h.block,
            focusAway: h.focusAway,
            ph,
            domPt: domPt ? { node: (domPt.node as unknown as SimElement).nodeName, offset: domPt.offset } : null,
            afterBrPos,
            nearPos,
            selAfterClick: sim.page.state.selection.main.head,
            inTextAfterClick: inText(sim.page.core),
            hasFocusAfterClick: sim.doc.hasFocus(),
            clickPrevented: ev.defaultPrevented,
            savedEmptySlice: elEmpty?.textContent,
          },
        } satisfies PageEmptyObs);
      },
    },
  ],
  check(_h, trace) {
    const out = trace.find((o) => o.checkpoint === "out")?.value as PageEmptyObs | undefined;
    if (!out) return violation("PAGE.EMPTY_BLOCKS_RENDER_EQUALS_FILE_AND_CLICK_RECLAIMS_CARET", "out", "missing observation");
    const want = {
      marginDrag: true,
      pressPutsItsCaret: true,
      emptiedDomMatchesFile: true,
      hasBrInDomAndFile: true,
      hasEmptyClass: true,
      domPosRoundTrips: true,
      posAfterBrMapsToBeforeBr: true,
      posNearMapsToBr: true,
      staysAfterFocusAway: true,
      roundTripsReload: true,
      clickNearReclaimsFocusAndCaret: true,
      retypeWorksAfterClickNear: true,
      cardFarAndControlsIgnored: true,
      doubleBackspaceAndUndoCoherent: true,
      noFlashOrReload: true,
    };
    const actual = {
      marginDrag: out.marginDrag,
      pressPutsItsCaret: out.pressPutsItsCaret,
      emptiedDomMatchesFile: out.emptiedDomMatchesFile,
      hasBrInDomAndFile: out.hasBrInDomAndFile,
      hasEmptyClass: out.hasEmptyClass,
      domPosRoundTrips: out.domPosRoundTrips,
      posAfterBrMapsToBeforeBr: out.posAfterBrMapsToBeforeBr,
      posNearMapsToBr: out.posNearMapsToBr,
      staysAfterFocusAway: out.staysAfterFocusAway,
      roundTripsReload: out.roundTripsReload,
      clickNearReclaimsFocusAndCaret: out.clickNearReclaimsFocusAndCaret,
      retypeWorksAfterClickNear: out.retypeWorksAfterClickNear,
      cardFarAndControlsIgnored: out.cardFarAndControlsIgnored,
      doubleBackspaceAndUndoCoherent: out.doubleBackspaceAndUndoCoherent,
      noFlashOrReload: out.noFlashOrReload,
    };
    const bad = differs("PAGE.EMPTY_BLOCKS_RENDER_EQUALS_FILE_AND_CLICK_RECLAIMS_CARET", "out", actual, want);
    return bad ?? pass;
  },
  calibrations: [
    {
      name: "rejects-click-near-failure",
      law: "PAGE.EMPTY_BLOCKS_RENDER_EQUALS_FILE_AND_CLICK_RECLAIMS_CARET",
      history: "card-div-escape",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { ...o, value: { ...(o.value as PageEmptyObs), clickNearReclaimsFocusAndCaret: false } } : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Oracle 2: Core Caret & Click-Near Boundary Contracts
// (`domAtPos` around non-editable runs, `posNear` backward/non-empty,
// `syncDOMSelection` restoring contenteditable, `caretBeside` readOnly / locked /
// island / non-empty flow / 20px card boundary / cursor checks)
// ============================================================================

defineOracle<Record<string, never>, Record<string, never>, { ok: true }>({
  id: "page.empty-blocks-caret-boundaries",
  owns: [
    "page-runtime/room/core.ts",
    "templates/shared/text/ui/input.ts",
    "templates/shared/text/ui/space.ts",
    "templates/shared/text/ui/editor.ts",
  ],
  law: {
    id: "PAGE.EMPTY_BLOCKS_CARET_AND_CLICK_BOUNDARIES",
    statement:
      "domAtPos skips non-editable runs (never placing the caret inside a <button>); posNear snaps backward into empty (br.from) and non-empty (textEnd) blocks; syncDOMSelection restores contenteditable when activeElement is body without contenteditable; caretBeside respects readOnly, locked blocks, islands, non-empty flow blocks, exact 20px styled-container vertical proximity, and openSpace cursor rules. Escape from a cell takes the caret to the first editable text after the table if present, leaving the source alone.",
    authority:
      "page-runtime/room/core.ts, templates/shared/text/ui/input.ts, templates/shared/text/ui/space.ts, templates/shared/text/ui/editor.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Struct({})),
  histories: {
    fixedSeeds: [0],
    runs: 1,
    constructed: [{ name: "all-caret-boundaries", enters: [], build: () => ({}) }],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(_h, observe) {
        const html =
          "<!doctype html><html><body>" +
          '<p id="p1">Alpha</p>' +
          '<p id="pbtn"><button>Go</button></p>' +
          '<p id="pbtn2">Hi <button>Go</button></p>' +
          '<p id="pe"><br></p>' +
          '<p id="plock"><br></p>' +
          '<div id="card">' +
          '<div id="ce"><br></div>' +
          "</div>" +
          "</body></html>";
        const sim = mountSimEditor(html);
        const p1 = sim.doc.querySelector("#p1")!;
        const pbtn = sim.doc.querySelector("#pbtn")!;
        const pbtn2 = sim.doc.querySelector("#pbtn2")!;
        const pe = sim.doc.querySelector("#pe")!;
        const plock = sim.doc.querySelector("#plock")!;
        const card = sim.doc.querySelector("#card")!;
        const ce = sim.doc.querySelector("#ce")!;
        plock.classList.add("erga-locked");
        p1.rect = rect(60, 20, 300, 24);
        pbtn.rect = rect(60, 50, 300, 24);
        pbtn2.rect = rect(60, 80, 300, 24);
        pe.rect = rect(60, 120, 300, 24);
        plock.rect = rect(60, 180, 300, 24);
        card.rect = rect(40, 240, 400, 120);
        card.computedStyle = { backgroundColor: "rgb(255, 255, 255)", borderStyle: "solid", cursor: "default" };
        ce.rect = rect(60, 260, 300, 24); // bottom = 284

        // 1. domAtPos never jumps into non-editable <button> runs.
        const uBtnOnly = sim.page.core.units[1]!;
        const uBtnAfter = sim.page.core.units[2]!;
        const ptOnly = domAtPos(sim.page.core, uBtnOnly.contentFrom);
        const ptAfter = domAtPos(sim.page.core, uBtnAfter.contentTo);
        const domAtPosButtonOk =
          !!ptOnly &&
          ptOnly.node === (pbtn as unknown as Node) &&
          ptOnly.offset === 0 &&
          !!ptAfter &&
          ptAfter.node !== (pbtn2.querySelector("button")!.firstChild as unknown as Node);

        // 2. posNear backward (after = false) snaps to br.from for empty block and textEnd for non-empty block.
        const uP1 = sim.page.core.units[0]!;
        const uPe = sim.page.core.units[3]!;
        const idxAfterPe = sim.doc.body.childNodes.indexOf(pe) + 1;
        const idxAfterP1 = sim.doc.body.childNodes.indexOf(p1) + 1;
        const backEmpty = posNear(sim.page.core, sim.doc.body as unknown as Node, idxAfterPe, false);
        const backText = posNear(sim.page.core, sim.doc.body as unknown as Node, idxAfterP1, false);
        const posNearBackOk = backEmpty === placeholderBr(sim.page.state.doc.toString(), uPe)!.from && backText === M.textEnd(uP1);

        // 3. syncDOMSelection directly restores contenteditable when activeElement === body without contenteditable.
        sim.page.host.editable(false);
        sim.doc.activeElement = sim.doc.body;
        sim.page.core.leftText = false;
        sim.page.host.syncDOMSelection(true);
        const syncRestoresCeOk = sim.doc.body.hasAttribute("contenteditable") && inText(sim.page.core);

        // 4. caretBeside respects readOnly, skips locked empty blocks, lands on non-empty flow block,
        //    and enforces the exact 20px vertical proximity boundary in styled containers (dy=20 hits, dy=21 misses).
        sim.page.setReadOnly(true);
        const roEv = sim.doc.dispatch({
          type: "mousedown",
          target: sim.doc.body,
          button: 0,
          detail: 1,
          clientX: 400,
          clientY: 130,
          cancelable: true,
        });
        sim.page.setReadOnly(false);

        // Click right beside locked #plock (y=190): must skip #plock and land on nearest unlocked block (#pe or #ce), NOT #plock!
        sim.doc.dispatch({
          type: "mousedown",
          target: sim.doc.body,
          button: 0,
          detail: 1,
          clientX: 400,
          clientY: 190,
          cancelable: true,
        });
        const skippedLocked = M.unitAt(sim.page.core.units, sim.page.state.selection.main.head)?.id !== 4;

        // Click beside non-empty #p1 on left (x=20, y=30) -> M.textStart(uP1); on right (x=400, y=30) -> M.textEnd(uP1).
        sim.doc.dispatch({
          type: "mousedown",
          target: sim.doc.body,
          button: 0,
          detail: 1,
          clientX: 20,
          clientY: 30,
          cancelable: true,
        });
        const flowLeftOk = sim.page.state.selection.main.head === M.textStart(uP1);
        sim.doc.dispatch({
          type: "mousedown",
          target: sim.doc.body,
          button: 0,
          detail: 1,
          clientX: 400,
          clientY: 30,
          cancelable: true,
        });
        const flowRightOk = sim.page.state.selection.main.head === M.textEnd(uP1);

        // Styled card boundary: #ce bottom is 284 -> y=305 (dy=21) misses, y=304 (dy=20) hits #ce!
        const miss21 = sim.doc.dispatch({
          type: "mousedown",
          target: card,
          button: 0,
          detail: 1,
          clientX: 380,
          clientY: 305,
          cancelable: true,
        });
        const hit20 = sim.doc.dispatch({
          type: "mousedown",
          target: card,
          button: 0,
          detail: 1,
          clientX: 380,
          clientY: 304,
          cancelable: true,
        });
        const uCe = sim.page.core.units[5]!;
        const cardBoundaryOk =
          !roEv.defaultPrevented &&
          skippedLocked &&
          flowLeftOk &&
          flowRightOk &&
          !miss21.defaultPrevented &&
          hit20.defaultPrevented &&
          sim.page.state.selection.main.head === placeholderBr(sim.page.state.doc.toString(), uCe)!.from;

        const table = "<table><tr><th><p>First</p></th><td>Last</td></tr></table>";
        const tableHtml = "<body>" + table + '<p id="locked">Locked</p><p hidden>Hidden</p><p><b>After</b></p><p>Later</p></body>';
        const { page, doc } = mountSimEditor(tableHtml);
        doc.querySelector("#locked")!.classList.add("erga-locked");
        const coords = page.host.coordsAtPos;
        page.host.coordsAtPos = (pos) => (pos === tableHtml.indexOf("Hidden") ? rect(0, 0, 0, 0) : coords(pos));
        const editor = page.editor!;
        doc.querySelector("#locked")!.focus();
        const ignored = !editor.leaveTable();
        editor.focus();
        const exit = editor.leaveTable() && page.state.selection.main.head === tableHtml.indexOf("After");
        const normal = !editor.leaveTable() && page.state.doc.toString() === tableHtml;
        const end = mountSimEditor("<body>" + table + "</body>").page;
        const atEnd = !end.editor!.leaveTable() && end.state.doc.toString() === "<body>" + table + "</body>";
        const pair = mountSimEditor("<body>" + table + table + "</body>").page;
        const nextTable = pair.editor!.leaveTable() && pair.state.selection.main.head === pair.state.doc.toString().lastIndexOf("First");
        observe("checks", {
          table: [ignored, exit, normal, atEnd, nextTable],
          domAtPosButtonOk,
          posNearBackOk,
          syncRestoresCeOk,
          cardBoundaryOk,
        });
      },
    },
  ],
  check(_h, trace) {
    return (
      differs("PAGE.EMPTY_BLOCKS_CARET_AND_CLICK_BOUNDARIES", "checks", trace.find((o) => o.checkpoint === "checks")?.value, {
        table: [true, true, true, true, true],
        domAtPosButtonOk: true,
        posNearBackOk: true,
        syncRestoresCeOk: true,
        cardBoundaryOk: true,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "rejects-broken-caret-boundary",
      law: "PAGE.EMPTY_BLOCKS_CARET_AND_CLICK_BOUNDARIES",
      history: "all-caret-boundaries",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "checks" ? { ...o, value: { ...(o.value as Record<string, unknown>), cardBoundaryOk: false } } : o
        ),
    },
  ],
  determinism: true,
});
