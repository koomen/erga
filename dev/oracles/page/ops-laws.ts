// Erga Oracle for Page Ops sanitizer, planner, Myers diff & caret mapping (`contracts/page/ops.ts`).
// Owned modules: contracts/page/ops.ts.

import { EditorState } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import {
  apiModuleOf,
  apiPathOf,
  applyChanges,
  changesOf,
  checkHtml,
  planPageOps,
  sharedImports,
  sharedParts,
} from "../../../contracts/page/ops.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const OpsScenarioSchema = Schema.Struct({
  benignAttr: Schema.Literals(["alt", "title", "class", "data-note"]),
  benignPhrase: Schema.Literals(["cat on mat", "based on true", "box one two", "on=1 onclick=x"]),
  xssPayload: Schema.Literals([
    '<div class="a"onclick="alert(1)">hi</div>',
    '<div/onclick="alert(1)">hi</div>',
    "<template><script>alert(1)</script></template>",
    '<template><div onclick="alert(1)">x</div></template>',
    "<script>x()</script>",
    "<erga-box>x</erga-box>",
    '<div data-erga-text="1">x</div>',
    "<div>unclosed",
    "<p>ok</p></div>",
  ]),
  setAttrName: Schema.Literals(["class", "role", "data-state"]),
  setAttrVal: Schema.Literals(["box", "card", 'say "hi"']),
  apiFile: Schema.Literals(["api.js", "real.js", "sub/api.js"]),
  opKind: Schema.Literals([
    "insert-after",
    "insert-before",
    "insert-into",
    "insert-prepend",
    "insert-into-empty",
    "insert-into-text",
    "move",
    "move-caret",
    "move-stay",
    "remove",
    "replace",
    "replace-list-insert",
    "replace-list-delete",
    "attr-set",
    "attr-del",
    "attr-del-absent",
    "caret",
  ]),
});

type OpsScenario = typeof OpsScenarioSchema.Type;

const OPS_DOC = `<body>
  <ul class="branch">
    <li id="a"><h3>One</h3></li>
    <li id="b"><h3>Two</h3></li>
  </ul>
  <div id="empty"></div>
  <p id="x" title="the class is red" data-role="role">Note</p>
</body>`;

defineOracle({
  id: "page.ops",
  owns: ["contracts/page/ops.ts"],
  law: {
    id: "page-ops-safety-and-soundness",
    statement:
      "checkHtml accepts benign quoted attribute text and safe <template>/self-closing/<pre> HTML while rejecting script/erga-*/on*/data-erga-*/unclosed/stray-end payloads; setAttr preserves quoted attributes, slash-separated attributes, and self-closing unquoted tags; apiModuleOf/apiPathOf ignore comments and normalize relative paths; sharedImports writes a module's imports of Erga's shared modules (/erga/…js, at a line's start) as its runner says and lists their paths, and leaves one in a comment, a dynamic one and a path with .. as they are; sharedParts gives those modules and the shared modules that they import from their own place (./part.js), each one time, and refuses one that Erga lacks or that is outside its shared modules; planPageOps/changesOf enforce single-element non-frame non-overlapping edits with minimal whole-element diffs and accurate caret mapping; an edit that says that the caret stays (op caret, stay: true) is still, names no place, and has no second caret.",
    authority: "contracts/page/ops.ts",
  },
  arbitrary: Arbitrary.schema(OpsScenarioSchema),
  states: ["benign-accepted", "xss-rejected", "attr-quote-safe", "commented-meta-ignored", "plan-applied"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "quoted-on-words-xss-bypasses-attr-and-meta",
        enters: ["benign-accepted", "xss-rejected", "attr-quote-safe", "commented-meta-ignored", "plan-applied"],
        build: (): OpsScenario => ({
          benignAttr: "alt",
          benignPhrase: "cat on mat",
          xssPayload: '<div class="a"onclick="alert(1)">hi</div>',
          setAttrName: "class",
          setAttrVal: "box",
          apiFile: "api.js",
          opKind: "attr-set",
        }),
      },
      {
        name: "template-script-rejected-and-move-caret",
        enters: ["benign-accepted", "xss-rejected", "attr-quote-safe", "commented-meta-ignored", "plan-applied"],
        build: (): OpsScenario => ({
          benignAttr: "title",
          benignPhrase: "based on true",
          xssPayload: "<template><script>alert(1)</script></template>",
          setAttrName: "role",
          setAttrVal: 'say "hi"',
          apiFile: "real.js",
          opKind: "move-caret",
        }),
      },
      {
        name: "move-with-a-caret-that-stays",
        enters: ["benign-accepted", "xss-rejected", "attr-quote-safe", "commented-meta-ignored", "plan-applied"],
        build: (): OpsScenario => ({
          benignAttr: "title",
          benignPhrase: "based on true",
          xssPayload: "<template><script>alert(1)</script></template>",
          setAttrName: "role",
          setAttrVal: 'say "hi"',
          apiFile: "real.js",
          opKind: "move-stay",
        }),
      },
      {
        name: "replace-list-diff-settle-and-prepend",
        enters: ["benign-accepted", "xss-rejected", "attr-quote-safe", "commented-meta-ignored", "plan-applied"],
        build: (): OpsScenario => ({
          benignAttr: "data-note",
          benignPhrase: "on=1 onclick=x",
          xssPayload: '<div/onclick="alert(1)">hi</div>',
          setAttrName: "data-state",
          setAttrVal: "card",
          apiFile: "sub/api.js",
          opKind: "replace-list-insert",
        }),
      },
    ],
  },
  model: (h) => ({
    benignAccepted: true,
    safeTemplateAccepted: true,
    selfCloseAccepted: true,
    preIndentPreserved: true,
    emptyRefused: true,
    xssRejected: true,
    quotedTitlePreserved: true,
    edgeAttrSafe: true,
    apiMod: h.apiFile,
    commentOnlyApiMod: null,
    apiPathOk: true,
    sharedImportsOk: true,
    sharedPartsOk: true,
    changesOfOk: true,
    cmMatches: true,
    opEffectOk: true,
    refusalsOk: true,
    deepOpsOk: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        let benignAccepted = true;
        try {
          checkHtml(`<img src="a.png" ${h.benignAttr}="${h.benignPhrase}">`);
          observe("reach", "benign-accepted");
        } catch {
          benignAccepted = false;
        }
        let safeTemplateAccepted = true;
        try {
          checkHtml(`<template><p data-erga-noedit>ok</p></template>`);
        } catch {
          safeTemplateAccepted = false;
        }
        let selfCloseAccepted = true;
        try {
          checkHtml(`<svg viewBox="0 0 1 1" />`);
        } catch {
          selfCloseAccepted = false;
        }
        let preIndentPreserved = false;
        try {
          const indented = checkHtml(`<div>\n    <pre>\n      keep\n    </pre>\n\n      <p>reindent</p>\n  </div>`);
          preIndentPreserved = indented.includes("\n      keep\n") && indented.includes("\n  <p>reindent</p>");
        } catch {
          preIndentPreserved = false;
        }
        let emptyRefused = false;
        try {
          checkHtml("   ");
        } catch {
          try {
            checkHtml(123 as unknown as string);
          } catch {
            emptyRefused = true;
          }
        }
        let xssRejected = false;
        try {
          checkHtml(h.xssPayload);
        } catch {
          xssRejected = true;
          observe("reach", "xss-rejected");
        }
        const attrSrc = `<body><div id="x" title="the ${h.setAttrName} is red">hi</div></body>`;
        const attrPlan = planPageOps(attrSrc, [{ op: "attr", el: "#x", name: h.setAttrName, value: h.setAttrVal }]);
        const attrNext = "error" in attrPlan ? "" : applyChanges(attrSrc, attrPlan.changes);
        const quotedTitlePreserved = attrNext.includes(`title="the ${h.setAttrName} is red"`) && attrNext.includes(` ${h.setAttrName}="`);
        if (quotedTitlePreserved) observe("reach", "attr-quote-safe");

        // Edge-case attribute bugs: unquoted attr before `/>` in self-closing tag, and slash-separated attr removal.
        const svgSrc = `<body><svg><rect id="r" x=1/></svg></body>`;
        const svgSet = planPageOps(svgSrc, [{ op: "attr", el: "#r", name: "x", value: "2" }]);
        const svgDel = planPageOps(svgSrc, [{ op: "attr", el: "#r", name: "x", value: null }]);
        const slashSrc = `<body><div/id="d"/class="a">hi</div></body>`;
        const slashDel = planPageOps(slashSrc, [{ op: "attr", el: "#d", name: "class", value: null }]);
        const edgeAttrSafe =
          !("error" in svgSet) &&
          applyChanges(svgSrc, svgSet.changes) === `<body><svg><rect id="r" x="2"/></svg></body>` &&
          !("error" in svgDel) &&
          applyChanges(svgSrc, svgDel.changes) === `<body><svg><rect id="r"/></svg></body>` &&
          !("error" in slashDel) &&
          applyChanges(slashSrc, slashDel.changes) === `<body><div/id="d">hi</div></body>`;

        const apiMod = apiModuleOf(`<!-- <meta name="erga-api" content="evil.js"> --><meta name="erga-api" content="${h.apiFile}">`);
        const commentOnlyApiMod = apiModuleOf(`<!-- <meta name="erga-api" content="evil.js"> -->`);
        if (apiMod === h.apiFile && commentOnlyApiMod === null) observe("reach", "commented-meta-ignored");

        const apiPathOk =
          apiPathOf("blog/post.html", '<meta name="erga-api" content="../api.js">') === "api.js" &&
          apiPathOf("blog/post.html", '<meta name="erga-api" content="/root/api.js">') === "root/api.js" &&
          apiPathOf("index.html", "<meta name='erga-api' content='./sub/a.js'>") === "sub/a.js" &&
          apiPathOf("index.html", "<p>none</p>") === null;

        // A module's imports of Erga's shared modules: each import that starts a line is written as its runner says,
        // and its path is listed. Not one in a comment, one made as the code runs, or one that goes up (..).
        const ownApi = `import deck from "/erga/deck/api.js";\nimport {\n  a,\n} from '/erga/a-b/c.js';\nexport { y } from "/erga/deck/api.js";\nimport x from './local.js';\n// import n from "/erga/none.js";\nimport("/erga/deck/api.js");\nimport z from "/erga/../secret.js";`;
        const shared = sharedImports(ownApi, (path) => `./erga/${path}`);
        const sharedImportsOk =
          shared.code ===
            ownApi
              .replace('import deck from "/erga/deck/api.js"', 'import deck from "./erga/deck/api.js"')
              .replace("'/erga/a-b/c.js'", "'./erga/a-b/c.js'")
              .replace('export { y } from "/erga/deck/api.js"', 'export { y } from "./erga/deck/api.js"') &&
          shared.paths.join() === "deck/api.js,a-b/c.js";

        // The shared modules that the module needs: those it names, and those that they import from their own place
        // (not one in a comment, or made as the code runs). One that Erga lacks, or that is outside its shared
        // modules, is refused, and never read.
        const MODS: Record<string, string> = {
          "deck/api.js":
            'import { a } from "./part.js";\nexport { b } from "../top.js";\n// import "./no.js";\nimport("./late.js");\nexport default a;',
          "deck/part.js": 'import "../top.js";\nexport const a = 1;',
          "top.js": "export const b = 2;",
          "out.js": 'import "../secret.js";',
          "../secret.js": "export default 0;",
          "lacks.js": 'import "./gone.js";',
        };
        const read = async (path: string) => MODS[path] ?? null;
        const why = (paths: string[]) =>
          sharedParts(paths, read).then(
            () => "",
            (e) => String((e as Error).message)
          );
        const sharedPartsOk =
          JSON.stringify(await sharedParts(["deck/api.js", "top.js"], read)) ===
            JSON.stringify({ "deck/api.js": MODS["deck/api.js"], "top.js": MODS["top.js"], "deck/part.js": MODS["deck/part.js"] }) &&
          (await why(["none.js"])) === "it imports /erga/none.js, and Erga has no shared module there" &&
          (await why(["out.js"])) === "/erga/out.js imports /erga/../secret.js, and Erga has no shared module there" &&
          (await why(["lacks.js"])) === "/erga/lacks.js imports /erga/gone.js, and Erga has no shared module there";

        const chRefused = changesOf(OPS_DOC, "myEdit", { refused: "nope" });
        const chErr = changesOf(OPS_DOC, "myEdit", []);
        const chOk = changesOf(OPS_DOC, "myEdit", [{ op: "attr", el: "#x", name: "data-erga-noedit", value: "1" }]);
        const changesOfOk =
          "refused" in chRefused &&
          chRefused.refused === "nope" &&
          "refused" in chErr &&
          chErr.refused.includes("myEdit") &&
          !("refused" in chOk) &&
          chOk.changes.length === 1;

        const ops =
          h.opKind === "insert-after"
            ? [{ op: "insert", after: "#a", html: `<li id="c">\n  <h3>New</h3>\n</li>` }]
            : h.opKind === "insert-before"
              ? [{ op: "insert", before: "#a", html: `<li id="c"><h3>New</h3></li>` }]
              : h.opKind === "insert-into"
                ? [{ op: "insert", into: "ul", html: `<li id="c"><h3>New</h3></li>` }]
                : h.opKind === "insert-prepend"
                  ? [{ op: "insert", prepend: "ul", html: `<li id="c"><h3>First</h3></li>` }]
                  : h.opKind === "insert-into-empty"
                    ? [{ op: "insert", into: "#empty", html: `<span id="c">In</span>` }]
                    : h.opKind === "insert-into-text"
                      ? [{ op: "insert", prepend: "#x", html: `<em id="c">Pre</em>` }]
                      : h.opKind === "move"
                        ? [{ op: "move", el: "#b", before: "#a" }]
                        : h.opKind === "move-caret"
                          ? [
                              { op: "move", el: "#b", before: "#a" },
                              { op: "caret", el: "#b", select: false },
                            ]
                          : h.opKind === "move-stay"
                            ? [
                                { op: "move", el: "#b", before: "#a" },
                                { op: "caret", stay: true },
                              ]
                            : h.opKind === "remove"
                              ? [{ op: "remove", el: "#a" }]
                              : h.opKind === "replace"
                                ? [{ op: "replace", el: "#x", html: `<p id="x" title="the class is red" data-role="role">Updated</p>` }]
                                : h.opKind === "replace-list-insert"
                                  ? [
                                      {
                                        op: "replace",
                                        el: "ul",
                                        html: `<ul class="branch">\n  <li id="a"><h3>One</h3></li>\n  <li id="m"><h3>Mid</h3></li>\n  <li id="b"><h3>Two</h3></li>\n</ul>`,
                                      },
                                    ]
                                  : h.opKind === "replace-list-delete"
                                    ? [
                                        {
                                          op: "replace",
                                          el: "ul",
                                          html: `<ul class="branch">\n  <li id="a"><h3>One</h3></li>\n</ul>`,
                                        },
                                      ]
                                    : h.opKind === "attr-set"
                                      ? [{ op: "attr", el: "#x", name: "class", value: "box" }]
                                      : h.opKind === "attr-del"
                                        ? [{ op: "attr", el: "ul", name: "class", value: null }]
                                        : h.opKind === "attr-del-absent"
                                          ? [{ op: "attr", el: "#x", name: "data-missing", value: null }]
                                          : [{ op: "caret", el: "#b", select: true }];
        const plan = planPageOps(OPS_DOC, ops);
        let cmMatches = false;
        let opEffectOk = false;
        if (!("error" in plan)) {
          const applied = applyChanges(OPS_DOC, plan.changes);
          const st = EditorState.create({ doc: OPS_DOC });
          cmMatches = st.update({ changes: st.changes(plan.changes) }).state.doc.toString() === applied;
          opEffectOk =
            h.opKind === "remove"
              ? !applied.includes('id="a"')
              : h.opKind === "move"
                ? applied.indexOf('id="b"') < applied.indexOf('id="a"') && plan.still === undefined
                : h.opKind === "move-stay"
                  ? applied.indexOf('id="b"') < applied.indexOf('id="a"') && plan.still === true && plan.caret === undefined
                  : h.opKind === "move-caret"
                    ? applied.indexOf('id="b"') < applied.indexOf('id="a"') &&
                      plan.caret != null &&
                      applied.slice(plan.caret.at, plan.caret.at + 11) === '<li id="b">' &&
                      plan.caret.select === false
                    : h.opKind === "replace"
                      ? applied.includes("Updated") &&
                        !applied.includes(">Note<") &&
                        plan.changes.length === 1 &&
                        plan.changes[0]!.insert === "Updated"
                      : h.opKind === "replace-list-insert"
                        ? applied.includes('id="m"') && plan.changes.every((c) => c.insert.indexOf("<") !== 0 || !c.insert.startsWith("</"))
                        : h.opKind === "replace-list-delete"
                          ? !applied.includes('id="b"') && applied.includes('id="a"')
                          : h.opKind === "attr-set"
                            ? applied.includes('class="box"')
                            : h.opKind === "attr-del"
                              ? applied.includes("<ul>")
                              : h.opKind === "attr-del-absent"
                                ? plan.changes.length === 0
                                : h.opKind === "insert-prepend"
                                  ? applied.indexOf('id="c"') < applied.indexOf('id="a"')
                                  : h.opKind === "caret"
                                    ? plan.caret?.select === true && applied.slice(plan.caret.at, plan.caret.at + 11) === '<li id="b">'
                                    : applied.includes('id="c"');
          observe("reach", "plan-applied");
        }

        // Comprehensive refusal guards
        const refusalsOk =
          "error" in planPageOps(OPS_DOC, [{ op: "remove", el: "body" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "move", el: "ul", into: "#a" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "insert", before: "#a", after: "#b", html: "<p>x</p>" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "insert", into: "#missing", html: "<p>x</p>" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "insert", into: "li", html: "<p>x</p>" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "insert", before: "", html: "<p>x</p>" }]) &&
          "error" in planPageOps(`<body><img id="i" src="a.png"></body>`, [{ op: "insert", into: "#i", html: "<p>x</p>" }]) &&
          "error" in planPageOps(`<body><textarea id="ta"></textarea></body>`, [{ op: "insert", into: "#ta", html: "<p>x</p>" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "bogus" }]) &&
          "error" in planPageOps(OPS_DOC, [null]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "attr", el: "#x", name: "1bad", value: "v" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "attr", el: "#x", name: "ONCLICK", value: "x()" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "attr", el: "#x", name: "data-erga-foo", value: "1" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "attr", el: "#x", name: "class", value: 42 as unknown as string }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "caret", el: "#a", select: "yes" as unknown as boolean }]) &&
          "error" in
            planPageOps(OPS_DOC, [
              { op: "caret", el: "#a" },
              { op: "caret", el: "#b" },
            ]) &&
          "error" in
            planPageOps(OPS_DOC, [
              { op: "caret", stay: true },
              { op: "caret", el: "#b" },
            ]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "caret", stay: true, el: "#a" }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "caret", stay: true, select: true }]) &&
          "error" in planPageOps(OPS_DOC, [{ op: "caret", stay: false }]) &&
          "error" in
            planPageOps(OPS_DOC, [
              { op: "remove", el: "#a" },
              { op: "caret", el: "#a" },
            ]) &&
          "error" in
            planPageOps(OPS_DOC, [
              { op: "remove", el: "ul" },
              { op: "attr", el: "#a", name: "class", value: "z" },
            ]) &&
          "error" in
            planPageOps(OPS_DOC, [
              { op: "remove", el: "#a" },
              { op: "replace", el: "#a", html: "<li>z</li>" },
            ]) &&
          "error" in planPageOps(`<body><p id="u">unclosed</body>`, [{ op: "remove", el: "#u" }]);

        // Multi-hunk Myers diff + settle() whole-element shifting + inline/empty place() + caretAt shifts + attr escaping
        const settleDoc = `<ul>\n  <li>A</li>\n  <li>B</li>\n</ul>`;
        const settleIns = planPageOps(settleDoc, [
          { op: "replace", el: "ul", html: `<ul>\n  <li>A</li>\n  <li>B</li>\n  <li>B</li>\n</ul>` },
        ]);
        const settleDel = planPageOps(`<ul>\n  <li>A</li>\n  <li>B</li>\n  <li>B</li>\n</ul>`, [
          { op: "replace", el: "ul", html: `<ul>\n  <li>A</li>\n  <li>B</li>\n</ul>` },
        ]);
        const multiCellDoc = `<tr><td>1</td><td>2</td><td>3</td><td>4</td></tr>`;
        const multiCell = planPageOps(multiCellDoc, [
          { op: "replace", el: "tr", html: `<tr><td>ONE</td><td>2</td><td>THREE</td><td>4</td></tr>` },
        ]);
        const emptyContainer = planPageOps(`<body>\n  <div id="e"></div>\n</body>`, [{ op: "insert", into: "#e", html: "<p>in</p>" }]);
        const textContainerInto = planPageOps(`<body><p id="t">hi</p></body>`, [{ op: "insert", into: "#t", html: "<b>!</b>" }]);
        const textContainerPrepend = planPageOps(`<body><p id="t">hi</p></body>`, [{ op: "insert", prepend: "#t", html: "<b>@</b>" }]);
        const inlinePlace = planPageOps(`<body><div><span id="s">a</span></div></body>`, [
          { op: "insert", before: "#s", html: "<i>L</i>" },
          { op: "insert", after: "#s", html: "<i>R</i>" },
        ]);
        const sameOffsetOrder = planPageOps(`<body><p id="p">a</p></body>`, [
          { op: "insert", after: "#p", html: "<p>1</p>" },
          { op: "insert", after: "#p", html: "<p>2</p>" },
        ]);
        const caretShifted = planPageOps(`<body><p id="a">one</p><p id="b">two</p><p id="c">three</p></body>`, [
          { op: "insert", before: "#a", html: "<p>PREFIX</p>" },
          { op: "insert", after: "#c", html: "<p>SUFFIX</p>" },
          { op: "caret", el: "#b" },
        ]);
        const selfCloseAddAttr = planPageOps(`<svg><rect id="r"/></svg>`, [{ op: "attr", el: "#r", name: "title", value: 'a"b&c' }]);
        const deepOpsOk =
          !("error" in settleIns) &&
          settleIns.changes.length === 1 &&
          settleIns.changes[0]!.insert.trim().startsWith("<li>") &&
          settleIns.changes[0]!.insert.trim().endsWith("</li>") &&
          applyChanges(settleDoc, settleIns.changes) === `<ul>\n  <li>A</li>\n  <li>B</li>\n  <li>B</li>\n</ul>` &&
          !("error" in settleDel) &&
          settleDel.changes.length === 1 &&
          applyChanges(`<ul>\n  <li>A</li>\n  <li>B</li>\n  <li>B</li>\n</ul>`, settleDel.changes) === settleDoc &&
          !("error" in multiCell) &&
          multiCell.changes.length === 2 &&
          applyChanges(multiCellDoc, multiCell.changes) === `<tr><td>ONE</td><td>2</td><td>THREE</td><td>4</td></tr>` &&
          !("error" in emptyContainer) &&
          applyChanges(`<body>\n  <div id="e"></div>\n</body>`, emptyContainer.changes) ===
            `<body>\n  <div id="e">\n    <p>in</p>\n  </div>\n</body>` &&
          !("error" in textContainerInto) &&
          applyChanges(`<body><p id="t">hi</p></body>`, textContainerInto.changes) === `<body><p id="t">hi<b>!</b></p></body>` &&
          !("error" in textContainerPrepend) &&
          applyChanges(`<body><p id="t">hi</p></body>`, textContainerPrepend.changes) === `<body><p id="t"><b>@</b>hi</p></body>` &&
          !("error" in inlinePlace) &&
          applyChanges(`<body><div><span id="s">a</span></div></body>`, inlinePlace.changes) ===
            `<body><div><i>L</i><span id="s">a</span><i>R</i></div></body>` &&
          !("error" in sameOffsetOrder) &&
          applyChanges(`<body><p id="p">a</p></body>`, sameOffsetOrder.changes) === `<body><p id="p">a</p><p>1</p><p>2</p></body>` &&
          !("error" in caretShifted) &&
          caretShifted.caret != null &&
          applyChanges(`<body><p id="a">one</p><p id="b">two</p><p id="c">three</p></body>`, caretShifted.changes).slice(
            caretShifted.caret.at,
            caretShifted.caret.at + 10
          ) === '<p id="b">' &&
          !("error" in selfCloseAddAttr) &&
          applyChanges(`<svg><rect id="r"/></svg>`, selfCloseAddAttr.changes) === `<svg><rect id="r" title="a&quot;b&amp;c"/></svg>`;

        observe("out", {
          benignAccepted,
          safeTemplateAccepted,
          selfCloseAccepted,
          preIndentPreserved,
          emptyRefused,
          xssRejected,
          quotedTitlePreserved,
          edgeAttrSafe,
          apiMod,
          commentOnlyApiMod,
          apiPathOk,
          sharedImportsOk,
          sharedPartsOk,
          changesOfOk,
          cmMatches,
          opEffectOk,
          refusalsOk,
          deepOpsOk,
        });
      },
    },
  ],
  check: (_h, trace, exp) => differs("page-ops-safety-and-soundness", "out", obsOf(trace, "out"), exp, "ops contract violated") ?? pass,
  calibrations: [
    {
      name: "xss-acceptance-caught",
      law: "page-ops-safety-and-soundness",
      difference: "violated",
      history: "quoted-on-words-xss-bypasses-attr-and-meta",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), xssRejected: false } } : o
        ),
    },
  ],
  determinism: true,
});
