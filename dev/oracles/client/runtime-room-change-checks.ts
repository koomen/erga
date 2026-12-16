// Deep behavioral boundary checks for page-runtime/room/change.ts,
// imported by dev/oracles/client/runtime-room-laws.ts.

import { Annotation, EditorState } from "@codemirror/state";
import * as M from "../../../shared/manuscript.ts";
import type { TextHalf } from "../../../contracts/page/editor.ts";
import { currentSelection, dispatch, make, redo, takePageEdits, undo } from "../../../page-runtime/room/change.ts";
import { analyze, createCore, markUnit, noHistory } from "../../../page-runtime/room/core.ts";
import { history } from "../../../page-runtime/room/history.ts";
import type { Mirror } from "../../../page-runtime/room/mirror.ts";
import { makeMiniDoc, type MiniNode, MiniText } from "./mini-dom.ts";
import { eq, fail, RoomEl } from "./runtime-room-checks.ts";

export async function checkChangeBoundaries(): Promise<string | null> {
  const initHtml = '<!doctype html><body><p id="a">hello</p><p>second</p></body>';
  const p1Start = initHtml.indexOf("hello");
  const p2Start = initHtml.indexOf("second");

  // --- A. Headless undoStep, external dup-id preservation, typedSpan, caretInText, notify fields, takePageEdits queue & guards, make() ---
  const customAnn = Annotation.define<string>();
  const updates: { docChanged: boolean; selectionSet: boolean; rendered: boolean; hasChanges: boolean; remote: boolean }[] = [];
  const notices: string[] = [];
  const state = EditorState.create({ doc: initHtml, selection: { anchor: p1Start + 5 }, extensions: [history()] });
  const ed = createCore(
    {
      state,
      headless: true,
      win: null,
      onNotice: (t) => notices.push(t),
      onUpdate: (u) =>
        updates.push({
          docChanged: u.docChanged,
          selectionSet: u.selectionSet,
          rendered: u.rendered,
          hasChanges: u.changes !== null,
          remote: u.remote,
        }),
    },
    {} as TextHalf
  );
  ed.units = analyze(ed, initHtml).units;

  // currentSelection with null doc falls back to state.selection.main
  if (currentSelection(ed).head !== p1Start + 5) return fail("currentSelection headless fallback");

  // takePageEdits with null win returns cleanly
  takePageEdits(ed);

  // Typing with undo omitted (auto undoOf -> "type") coalesces two consecutive inputs into 1 undo step, and tracks typedSpan
  dispatch(ed, {
    changes: { from: p1Start + 5, to: p1Start + 5, insert: "!" },
    selection: { anchor: p1Start + 6 },
    userEvent: "input.type",
  });
  if (!ed.typedSpan || ed.typedSpan.from !== p1Start + 5 || ed.typedSpan.to !== p1Start + 6)
    return fail(`typedSpan after input.type: ${JSON.stringify(ed.typedSpan)}`);
  const lastU = updates.at(-1)!;
  if (!lastU.docChanged || !lastU.selectionSet || lastU.rendered || !lastU.hasChanges || lastU.remote)
    return fail(`notify fields on docChanged: ${JSON.stringify(lastU)}`);

  dispatch(ed, {
    changes: { from: p1Start + 6, to: p1Start + 6, insert: "?" },
    selection: { anchor: p1Start + 7 },
    userEvent: "input.type",
  });
  // delete.backward shrinks typedSpan instead of resetting to null!
  dispatch(ed, {
    changes: { from: p1Start + 6, to: p1Start + 7, insert: "" },
    selection: { anchor: p1Start + 6 },
    userEvent: "delete.backward",
  });
  if (!ed.typedSpan || ed.typedSpan.to !== p1Start + 6) return fail(`typedSpan after delete.backward: ${JSON.stringify(ed.typedSpan)}`);

  // Selection-only inside typedSpan vs outside typedSpan + notify fields
  dispatch(ed, { selection: { anchor: p1Start + 5 } });
  const selU = updates.at(-1)!;
  if (selU.docChanged || !selU.selectionSet || selU.rendered || selU.hasChanges || selU.remote)
    return fail(`notify fields on selection: ${JSON.stringify(selU)}`);
  dispatch(ed, { selection: { anchor: p2Start } });
  if (ed.typedSpan !== null) return fail("typedSpan must reset on select outside span");

  // Auto undoOf -> "own" vs "type" under same "input.type" userEvent (isolates structural edit, preserves single & array annotations!)
  const beforeIso = ed.state.doc.toString();
  dispatch(ed, { changes: { from: p1Start + 5, to: p1Start + 5, insert: "a" }, userEvent: "input.type" });
  const afterA = ed.state.doc.toString();
  // Structural tag edit under "input.type" with undo omitted -> undoOf returns "own" -> isolated from "a" AND preserves annotations!
  const bodyEnd = afterA.indexOf("</body>");
  dispatch(ed, {
    changes: { from: bodyEnd, to: bodyEnd, insert: "<p>block1</p>" },
    userEvent: "input.type",
    annotations: customAnn.of("single"),
  });
  const afterB1 = ed.state.doc.toString();
  // Explicit undo="own" on plain typing ALSO isolates from preceding edit!
  dispatch(
    ed,
    { changes: { from: p1Start + 6, to: p1Start + 6, insert: "b" }, userEvent: "input.type", annotations: [customAnn.of("arr")] },
    "own"
  );
  if (!undo(ed) || ed.state.doc.toString() !== afterB1) return fail("explicit undo=own isolates typing");
  if (!undo(ed) || ed.state.doc.toString() !== afterA) return fail("auto undoOf=own isolates structural tag edit");
  if (!undo(ed) || ed.state.doc.toString() !== beforeIso) return fail("undo restores before typing");
  // Preserving single & array spec.annotations (noHistory must NOT be clobbered by undoStep!)
  const beforeNoHist = ed.state.doc.toString();
  const nhEnd1 = beforeNoHist.indexOf("</body>");
  dispatch(ed, { changes: { from: nhEnd1, to: nhEnd1, insert: "<p>nh1</p>" }, userEvent: "input.type", annotations: noHistory() }, "own");
  const nhEnd2 = ed.state.doc.toString().indexOf("</body>");
  dispatch(ed, { changes: { from: nhEnd2, to: nhEnd2, insert: "<p>nh2</p>" }, userEvent: "input.type", annotations: [noHistory()] }, "own");
  undo(ed);
  if (!ed.state.doc.toString().includes("<p>nh1</p>") || !ed.state.doc.toString().includes("<p>nh2</p>"))
    return fail("undoStep must preserve single & array spec.annotations (noHistory)");
  redo(ed);

  // External edit inserting duplicate id="a" MUST KEEP duplicate id="a"!
  const extAt = ed.state.doc.toString().indexOf("</body>");
  dispatch(ed, { changes: { from: extAt, to: extAt, insert: '<p id="a">ext</p>' }, userEvent: "external" });
  if ((ed.state.doc.toString().match(/\bid="a"/g) ?? []).length !== 2) return fail("external edit must keep duplicate id");
  undo(ed);

  // Transaction instance passed directly to dispatch() bypasses undoStep & dup-id stripping
  const rawTr = ed.state.update({ changes: { from: extAt, to: extAt, insert: '<p id="a">tx</p>' }, userEvent: "input.paste" });
  dispatch(ed, rawTr);
  if ((ed.state.doc.toString().match(/\bid="a"/g) ?? []).length !== 2) return fail("Transaction instance must bypass dup-id stripping");
  undo(ed);

  // caretInText: empty selection outside text block snaps into nearest unit; non-empty selection stays untouched
  dispatch(ed, { changes: { from: p1Start, to: p1Start, insert: "X" }, selection: { anchor: 0 }, userEvent: "input.type" }, "own");
  if (ed.state.selection.main.head === 0) return fail("caretInText must move empty caret at 0 into text unit");
  dispatch(
    ed,
    { changes: { from: p1Start, to: p1Start + 1, insert: "" }, selection: { anchor: 0, head: 5 }, userEvent: "delete.backward" },
    "own"
  );
  if (ed.state.selection.main.anchor !== 0 || ed.state.selection.main.head !== 5)
    return fail("caretInText must not alter non-empty selection");

  // make(): default insert selects new block; whitespace insert collapses at end; explicit caret; ed.text=null skips unit selection
  const beforeMake = ed.state.doc.toString();
  const makeAt = beforeMake.indexOf("</body>");
  make(ed, [{ from: makeAt, to: makeAt, insert: "<p>new block</p>" }]);
  const selAfterMake = ed.state.selection.main;
  if (selAfterMake.empty || ed.state.doc.sliceString(selAfterMake.from, selAfterMake.to) !== "new block")
    return fail(`make() default insert selects new text: ${selAfterMake.from}..${selAfterMake.to}`);

  make(ed, [{ from: makeAt, to: makeAt, insert: "   " }]);
  if (!ed.state.selection.main.empty) return fail("make() whitespace-only insert collapses caret");

  make(ed, [{ from: makeAt, to: makeAt + 3, insert: "" }], "input.page", { at: 999_999, select: false });
  if (!ed.state.selection.main.empty) return fail("make() explicit caret past end falls back to last unit");

  // still (attributes alone changed): the caret stays where it is, mapped through the change
  // (A paragraph with text: without `still` its text is selected, as new text is.)
  const stillDoc = ed.state.doc.toString(),
    stillP = /<p[^>]*>[^<]+<\/p>/.exec(stillDoc);
  if (!stillP) return fail("make() still: the page has no paragraph with text");
  const tagEnd = stillDoc.indexOf(">", stillP.index),
    caretWas = stillP.index + stillP[0].length - "</p>".length;
  dispatch(ed, { selection: { anchor: caretWas }, userEvent: "select" }, "own");
  make(ed, [{ from: tagEnd, to: tagEnd, insert: ' class="k"' }], "input.page", undefined, true);
  if (!ed.state.selection.main.empty || ed.state.selection.main.head !== caretWas + ' class="k"'.length)
    return fail(`make() still keeps the caret: ${ed.state.selection.main.head} != ${caretWas + ' class="k"'.length}`);
  undo(ed);

  // Custom-editor page (ed.text = null): make() applies without selecting text unit
  const edNoText = createCore(
    { state: EditorState.create({ doc: initHtml, selection: { anchor: 0 }, extensions: [history()] }), headless: true, win: null },
    null
  );
  make(edNoText, [{ from: initHtml.indexOf("</body>"), to: initHtml.indexOf("</body>"), insert: "<p>x</p>" }]);
  if (!edNoText.state.doc.toString().includes("<p>x</p>")) return fail("make() with ed.text=null");

  // --- B. Non-headless currentSelection, scrollCaretIntoView (vertical + horizontal + input.drop), ed.unshown/isStale reload, takePageEdits queue & missing pageEdit ---
  const pEl = new RoomEl("p");
  const pText = new MiniText("hello");
  pEl.appendChild(pText);
  const scrollBox = new RoomEl("div");
  scrollBox.scrollWidth = 500;
  scrollBox.clientWidth = 200;
  scrollBox.clientLeft = 2;
  scrollBox.rectLeft = 10;
  scrollBox.scrollLeft = 0;
  scrollBox.appendChild(pEl);

  const nonScrollBox = new RoomEl("div");
  nonScrollBox.scrollWidth = 500;
  nonScrollBox.clientWidth = 200;
  nonScrollBox.scrollLeft = 0;
  nonScrollBox.appendChild(scrollBox);

  const nhDoc = makeMiniDoc([], [nonScrollBox]);
  const nhBody = nhDoc.body as RoomEl;
  let hostFocused = 0;
  (nhBody as unknown as { focus: () => void }).focus = () => hostFocused++;
  pEl.ownerDocument = nhDoc;
  scrollBox.ownerDocument = nhDoc;
  nonScrollBox.ownerDocument = nhDoc;

  let caretRect = { left: 250, top: 10, bottom: 30, right: 260, width: 10, height: 20 };
  let domSel: { anchorNode: MiniNode; anchorOffset: number; focusNode: MiniNode; focusOffset: number } | null = null;
  const scrollByCalls: [number, number][] = [];
  let winFocused = 0,
    docFocused = false;
  const reloadReasons: string[] = [];

  const nhWin = {
    innerHeight: 400,
    scrollX: 0,
    scrollY: 0,
    focus: () => winFocused++,
    scrollTo: () => {},
    scrollBy: (dx: number, dy: number) => scrollByCalls.push([dx, dy]),
    getComputedStyle: (el: unknown) => ({ overflowX: el === scrollBox ? "auto" : "hidden" }),
    __ergaCallQueue: [] as [unknown, unknown, (r: unknown) => void][],
  } as unknown as Window & {
    __ergaCall?: (edit: unknown, input: unknown) => Promise<{ ok: boolean; error?: string }>;
    __ergaCallQueue?: [unknown, unknown, (r: unknown) => void][];
  };

  const fullNhDoc = {
    ...nhDoc,
    defaultView: nhWin,
    hasFocus: () => docFocused,
    getSelection: () =>
      domSel
        ? {
            ...domSel,
            setBaseAndExtent() {},
          }
        : null,
    createRange: () => ({
      setStart() {},
      setEnd() {},
      getClientRects: () => [caretRect],
      comparePoint: () => 0,
    }),
  } as unknown as Document;

  const nhHtml = "<!doctype html><body><p>hello</p></body>";
  const nhP = nhHtml.indexOf("hello");
  let queuedResult: unknown = null;
  nhWin.__ergaCallQueue!.push(["preQueued", { x: 1 }, (r) => (queuedResult = r)]);

  const edLive = createCore(
    {
      state: EditorState.create({ doc: nhHtml, selection: { anchor: nhP }, extensions: [history()] }),
      headless: false,
      win: nhWin,
      onReload: (_view, reason) => reloadReasons.push(reason ?? ""),
      onNotice: (t) => notices.push(t),
    },
    {} as TextHalf
  );
  edLive.doc = fullNhDoc;
  edLive.host = nhBody as unknown as HTMLElement;
  const analysis = analyze(edLive, nhHtml);
  edLive.units = analysis.units;
  edLive.tree = analysis.tree;
  const u0 = edLive.units[0]!;
  markUnit(edLive, u0, pEl as unknown as Element);
  edLive.mirror = {
    nodeOf: (sn: M.SourceNode) => (sn.kind === "element" ? (pEl as unknown as Node) : (pText as unknown as Node)),
    move: () => {},
    plan: () => null,
    reconcile: () => null,
  } as unknown as Mirror;

  // currentSelection(): reads moved DOM selection, updates edLive.state & typedSpan
  edLive.typedSpan = { from: nhP, to: nhP + 1 };
  domSel = { anchorNode: pText, anchorOffset: 4, focusNode: pText, focusOffset: 4 };
  const cs1 = currentSelection(edLive);
  if (cs1.head !== nhP + 4 || edLive.state.selection.main.head !== nhP + 4 || edLive.typedSpan !== null)
    return fail(`currentSelection update: head=${cs1.head} span=${JSON.stringify(edLive.typedSpan)}`);
  // Same spot returns main without re-updating; changing only head (not anchor) DOES update!
  const stateBeforeSame = edLive.state;
  const cs2 = currentSelection(edLive);
  if (cs2.head !== nhP + 4 || edLive.state !== stateBeforeSame) return fail("currentSelection sameSpot no-op");
  domSel = { anchorNode: pText, anchorOffset: 4, focusNode: pText, focusOffset: 2 };
  const cs3 = currentSelection(edLive);
  if (cs3.anchor !== nhP + 4 || cs3.head !== nhP + 2 || edLive.state.selection.main.head !== nhP + 2)
    return fail("currentSelection head-only move updates state");

  // scrollCaretIntoView: vertical top (<80 -> r.top - 80 = -70) + horizontal right (left=250 > 12+200-24=188 -> +62); nonScrollBox untouched
  scrollByCalls.length = 0;
  caretRect = { left: 250, top: 10, bottom: 30, right: 260, width: 10, height: 20 };
  dispatch(edLive, { selection: { anchor: nhP + 2 }, scrollIntoView: true });
  if (!eq(scrollByCalls.length, 1) || !eq(scrollByCalls[0]![1], -70) || !eq(scrollBox.scrollLeft, 62) || !eq(nonScrollBox.scrollLeft, 0))
    return fail(`scrollCaretIntoView top+right: scrollBy=${JSON.stringify(scrollByCalls)} boxLeft=${scrollBox.scrollLeft}`);

  // scrollCaretIntoView: vertical bottom (> 400 - 100 = 300 -> r.bottom - 300 = +50) + horizontal left (< 12+24=36 -> -31)
  scrollByCalls.length = 0;
  caretRect = { left: 5, top: 320, bottom: 350, right: 15, width: 10, height: 30 };
  dispatch(edLive, { selection: { anchor: nhP + 3 }, scrollIntoView: true });
  if (!eq(scrollByCalls.length, 1) || !eq(scrollByCalls[0]![1], 50) || !eq(scrollBox.scrollLeft, 31))
    return fail(`scrollCaretIntoView bottom+left: scrollBy=${JSON.stringify(scrollByCalls)} boxLeft=${scrollBox.scrollLeft}`);

  // input.drop docChanged must NOT call scrollCaretIntoView!
  scrollByCalls.length = 0;
  caretRect = { left: 250, top: 10, bottom: 30, right: 260, width: 10, height: 20 };
  dispatch(edLive, { changes: { from: nhP + 5, to: nhP + 5, insert: "!" }, userEvent: "input.drop" });
  if (scrollByCalls.length !== 0) return fail("input.drop must not scrollCaretIntoView");

  // Regular text docChanged at the caret (typing; not input.drop) DOES call scrollCaretIntoView, and stays shown (no
  // unshown reload)! (An edit elsewhere that leaves the caret where it was, a to-do's tick, does not: change.ts.)
  edLive.rendering = false;
  edLive.unshown = false;
  scrollByCalls.length = 0;
  reloadReasons.length = 0;
  dispatch(edLive, { changes: { from: nhP + 3, to: nhP + 3, insert: "?" }, userEvent: "input.type" });
  if (scrollByCalls.length !== 1 || edLive.rendering || reloadReasons.length !== 0)
    return fail(`docChanged text scroll: scroll=${scrollByCalls.length} reload=${JSON.stringify(reloadReasons)}`);

  // Non-reconcilable structural edit sets ed.unshown=true -> triggers requestReload("unshown")!
  const styleAt = edLive.state.doc.toString().indexOf("</body>");
  dispatch(edLive, { changes: { from: styleAt, to: styleAt, insert: "<style>a{}</style>" }, userEvent: "input.paste" });
  if (!edLive.rendering || reloadReasons.at(-1) !== "unshown")
    return fail(`docChanged unshown reload: rendering=${edLive.rendering} reload=${JSON.stringify(reloadReasons)}`);

  // takePageEdits drains __ergaCallQueue; missing ed.config.pageEdit & non-string edit name refused
  takePageEdits(edLive);
  await Promise.resolve();
  await Promise.resolve();
  const qRes = queuedResult as { ok?: boolean; error?: string } | null;
  if (!qRes || qRes.ok !== false || !qRes.error) return fail(`takePageEdits queue drain + missing pageEdit: ${JSON.stringify(qRes)}`);
  const badTypeRes = await nhWin.__ergaCall!(123, {});
  if (badTypeRes.ok !== false || !badTypeRes.error) return fail("takePageEdits non-string edit name");

  // make() when clean focuses window without reloading; when stale calls requestReload("page-edit")
  edLive.rendering = false;
  edLive.staleSince = null;
  edLive.unshown = false;
  reloadReasons.length = 0;
  winFocused = 0;
  make(edLive, [{ from: nhP, to: nhP, insert: "A" }]);
  if (reloadReasons.length !== 0 || winFocused !== 1)
    return fail(`make clean focus: reload=${JSON.stringify(reloadReasons)} focus=${winFocused}`);
  // A still edit while a control of the page's has the focus (the document has it, the text does not) leaves it there;
  // while the page has no focus at all, the window takes it as ever
  docFocused = true;
  hostFocused = 0;
  make(edLive, [{ from: nhP, to: nhP, insert: "C" }], "input.page", undefined, true);
  if (winFocused !== 1 || hostFocused !== 0 || edLive.leftText)
    return fail(`make still, focus in a control of the page's: focus=${winFocused} host=${hostFocused} left=${edLive.leftText}`);
  docFocused = false;
  make(edLive, [{ from: nhP, to: nhP, insert: "D" }], "input.page", undefined, true);
  if (Number(winFocused) !== 2 || hostFocused === 0)
    return fail(`make still, the page without focus: focus=${winFocused} host=${hostFocused}`);
  edLive.staleSince = "stale";
  make(edLive, [{ from: nhP, to: nhP, insert: "B" }]);
  if (reloadReasons.at(-1) !== "page-edit") return fail(`make stale reload: ${JSON.stringify(reloadReasons)}`);

  return null;
}
