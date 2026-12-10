// Erga Oracles for System 4 Text Editor API (`templates/shared/text/api/`):
//   - templates/shared/text/api/markdown.ts
//   - templates/shared/text/api/format.ts
//   - templates/shared/text/api/edits.ts

import { ChangeSet, Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as M from "../../../shared/manuscript.ts";
import { textApi } from "../../../templates/shared/text/api/edits.ts";
import {
  applyLink,
  clearStyles,
  hasStyle,
  linkOf,
  safeLink,
  toggleStoredStyle,
  toggleStyle,
  typeWithStored,
} from "../../../templates/shared/text/api/format.ts";
import { blockRule, enterRule, inputRule, linkRule, slashTable, slashText, tableRow } from "../../../templates/shared/text/api/markdown.ts";
import type { Page } from "../../../templates/shared/text/api/rules.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const makePage = (src: string): Page => {
  const a = M.analyzeHtml(src);
  return { src, units: a.units, decode: M.basicDecoder, editable: () => true, open: () => false };
};

const applyStepChanges = (src: string, changes: readonly { from: number; to?: number; insert?: string }[]) =>
  ChangeSet.of(
    changes.map((c) => ({ from: c.from, to: c.to ?? c.from, insert: c.insert ?? "" })),
    src.length
  )
    .apply(Text.of(src.split("\n")))
    .toString();

// ===========================================================================
// ORACLE 1: Markdown rules & inline formatting (`markdown.ts`, `format.ts`)
// ===========================================================================

const MarkdownScenarioSchema = Schema.Struct({
  evilScheme: Schema.Literals(["javascript:x", "data:text/html,hi", "vbscript:x", "JavaScript:alert(1)"]),
  prefix: Schema.Literals(["", "\u0001", "\u0000", "\u0009", " \u0007"]),
  safeUrl: Schema.Literals(["https://example.com", "mailto:ada@example.com", "tel:+15551234", "#section", "/about", "./post.html"]),
  mdKind: Schema.Literals(["bold", "italic", "code", "heading", "bullet", "numbered", "todo", "quote"]),
  word: Schema.Literals(["hello", "notes", "world"]),
});

type MarkdownScenario = typeof MarkdownScenarioSchema.Type;

defineOracle({
  id: "page.text-markdown-and-format",
  owns: ["templates/shared/text/api/markdown.ts", "templates/shared/text/api/format.ts"],
  law: {
    id: "markdown-safe-links-and-format",
    statement:
      "inputRule and safeLink reject script/data/vbscript URLs even with leading/embedded C0 control characters, accept safe web/mail/tel/relative URLs, expand inline/block Markdown cleanly, and toggleStyle/clearStyles/applyLink preserve balanced HTML.",
    authority: "templates/shared/text/api/markdown.ts, templates/shared/text/api/format.ts",
  },
  arbitrary: Arbitrary.schema(MarkdownScenarioSchema),
  states: ["evil-link-blocked", "safe-link-accepted", "md-expanded", "style-toggled"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "c0-prefixed-javascript-blocked-and-bold-expanded",
        enters: ["evil-link-blocked", "safe-link-accepted", "md-expanded", "style-toggled"],
        build: (): MarkdownScenario => ({
          evilScheme: "javascript:x",
          prefix: "\u0001",
          safeUrl: "https://example.com",
          mdKind: "bold",
          word: "hello",
        }),
      },
      {
        name: "data-url-blocked-and-todo-expanded",
        enters: ["evil-link-blocked", "safe-link-accepted", "md-expanded", "style-toggled"],
        build: (): MarkdownScenario => ({
          evilScheme: "data:text/html,hi",
          prefix: "\u0000",
          safeUrl: "/about",
          mdKind: "todo",
          word: "notes",
        }),
      },
    ],
  },
  model: (h) => {
    const mdExpected =
      h.mdKind === "bold"
        ? `<p><strong>${h.word}</strong></p>`
        : h.mdKind === "italic"
          ? `<p><em>${h.word}</em></p>`
          : h.mdKind === "code"
            ? `<p><code>${h.word}</code></p>`
            : h.mdKind === "heading"
              ? `<h2>${h.word}</h2>`
              : h.mdKind === "bullet"
                ? `<ul>\n  <li>${h.word}</li>\n</ul>`
                : h.mdKind === "numbered"
                  ? `<ol start="3">\n  <li>${h.word}</li>\n</ol>`
                  : h.mdKind === "todo"
                    ? `<ul>\n  <li style="list-style: none"><input type="checkbox"> ${h.word}</li>\n</ul>`
                    : `<blockquote>\n  <p>${h.word}</p>\n</blockquote>`;
    return {
      evilSafeLink: false,
      evilInputBlocked: true,
      safeLinkOk: true,
      safeInputHref: h.safeUrl,
      mdAfter: mdExpected,
      mdMetaOk: true,
      autoLinkOk: true,
      slashCmd: "table",
      slashTableHasCells: true,
      styleRoundtrip: `<p>${h.word}</p>`,
      applyLinkOk: `<p><a href="https://example.com">${h.word}</a></p>`,
      unlinkOk: `<p>${h.word}</p>`,
      extraMarkdownOk: true,
      extraFormatOk: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const evilUrl = `${h.prefix}${h.evilScheme}`;
        const evilSafeLink = safeLink(evilUrl);
        const evilSrc = `<p>[click](${evilUrl})</p>`;
        const evilPage = makePage(evilSrc);
        const evilStep = inputRule(evilPage, evilPage.units[0]!.contentTo);
        const evilInputBlocked = evilStep === null;
        if (!evilSafeLink && evilInputBlocked) observe("reach", "evil-link-blocked");

        const safeLinkOk = safeLink(h.safeUrl);
        const safeSrc = `<p>[go](${h.safeUrl})</p>`;
        const safePage = makePage(safeSrc);
        const safeStep = inputRule(safePage, safePage.units[0]!.contentTo);
        const safeOut = safeStep ? applyStepChanges(safeSrc, safeStep.changes) : "";
        const safeInputHref = /href="([^"]*)"/.exec(safeOut)?.[1] ?? null;
        if (safeLinkOk && safeInputHref === h.safeUrl) observe("reach", "safe-link-accepted");

        let mdAfter = "";
        let mdMetaOk = false;
        if (h.mdKind === "bold" || h.mdKind === "italic" || h.mdKind === "code") {
          const delim = h.mdKind === "bold" ? "**" : h.mdKind === "italic" ? "*" : "`";
          const src = `<p>${delim}${h.word}${delim}</p>`;
          const p = makePage(src);
          const step = inputRule(p, p.units[0]!.contentTo);
          mdAfter = step ? applyStepChanges(src, step.changes) : src;
          mdMetaOk = !!step && step.userEvent === "input.format" && step.undo === "own";
        } else {
          const marker =
            h.mdKind === "heading"
              ? "## "
              : h.mdKind === "bullet"
                ? "- "
                : h.mdKind === "numbered"
                  ? "3. "
                  : h.mdKind === "todo"
                    ? "[ ] "
                    : "> ";
          const src = `<p>${marker}${h.word}</p>`;
          const p = makePage(src);
          const step = blockRule(p, p.units[0]!.contentFrom + marker.length);
          mdAfter = step ? applyStepChanges(src, step.changes) : src;
          mdMetaOk = !!step && step.userEvent === "input.format" && step.undo === "own";
        }
        if (mdAfter) observe("reach", "md-expanded");

        const autoSrc = `<p>see "https://example.com" </p>`;
        const autoPage = makePage(autoSrc);
        const autoStep = linkRule(autoPage, autoPage.units[0]!.contentTo, {
          from: autoPage.units[0]!.contentFrom,
          to: autoPage.units[0]!.contentTo,
        });
        const autoAfter = autoStep ? applyStepChanges(autoSrc, autoStep.changes) : "";
        const autoLinkOk = autoAfter === `<p>see "<a href="https://example.com">https://example.com</a>" </p>`;

        const slSrc = `<p>/table</p>`;
        const slPage = makePage(slSrc);
        const slashCmd = slashText(slPage, { empty: true, head: slPage.units[0]!.contentTo });
        const tblStep = slashTable(slSrc, slPage.units[0]!);
        const tblOut = applyStepChanges(slSrc, tblStep.changes);
        const slashTableHasCells = tblOut.includes("<table") && tblOut.includes("<th>") && tblOut.includes("<td>");

        const fmtSrc = `<p>${h.word}</p>`;
        const fmtP1 = makePage(fmtSrc);
        const s1 = toggleStyle(fmtP1, fmtP1.units[0]!.contentFrom, fmtP1.units[0]!.contentTo, "strong");
        const boldSrc = s1 && "changes" in s1 ? applyStepChanges(fmtSrc, s1.changes) : fmtSrc;
        const fmtP2 = makePage(boldSrc);
        const s2 = clearStyles(fmtP2, fmtP2.units[0]!.contentFrom, fmtP2.units[0]!.contentTo);
        const styleRoundtrip = s2 && "changes" in s2 ? applyStepChanges(boldSrc, s2.changes) : boldSrc;
        if (boldSrc.includes("<strong>") && styleRoundtrip === fmtSrc) observe("reach", "style-toggled");

        const lk = applyLink(fmtP1, fmtP1.units[0]!.contentFrom, fmtP1.units[0]!.contentTo, { url: "https://example.com" });
        const applyLinkOk = lk && "changes" in lk ? applyStepChanges(fmtSrc, lk.changes) : "";
        const lp = makePage(applyLinkOk);
        const ulk = applyLink(lp, lp.units[0]!.contentFrom, lp.units[0]!.contentTo, { url: "" });
        const unlinkOk = ulk && "changes" in ulk ? applyStepChanges(applyLinkOk, ulk.changes) : "";

        // Extra markdown.ts coverage: enterRule (code+hr), tableRow, blockRule after <br> & list join & li todoRule, all inline patterns & guards, linkRule guards, slashText guards.
        const codeEnterPage = makePage("<p>```js</p>");
        const codeEnter = enterRule(codeEnterPage, codeEnterPage.units[0]!.contentTo);
        const hrEnterPage = makePage("<p>---</p>");
        const hrEnter = enterRule(hrEnterPage, hrEnterPage.units[0]!.contentTo);
        const tblPage = makePage("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>");
        const tblRowStep = tableRow(tblPage, tblPage.units[3]!.contentTo);
        const brPage = makePage("<p>line1<br>## head</p>");
        const brStep = blockRule(brPage, brPage.src.indexOf("head"));
        const joinPage = makePage("<ul>\n  <li>a</li>\n</ul>\n<p>- b</p>\n<ul>\n  <li>c</li>\n</ul>");
        const joinStep = blockRule(joinPage, joinPage.units[1]!.contentFrom + 2);
        const liTodoPage = makePage("<ul><li>[x] done</li></ul>");
        const liTodoStep = blockRule(liTodoPage, liTodoPage.units[0]!.contentFrom + 4);
        const strikePage = makePage("<p>~~no~~</p>");
        const strikeStep = inputRule(strikePage, strikePage.units[0]!.contentTo);
        const bothPage = makePage("<p>***both***</p>");
        const bothStep = inputRule(bothPage, bothPage.units[0]!.contentTo);
        const inCodePage = makePage("<p><code>**no**</code></p>");
        const inCodeStep = inputRule(inCodePage, inCodePage.units[0]!.contentTo - 7);
        const imgBangPage = makePage("<p>![alt](https://example.com/a.png)</p>");
        const imgBangStep = inputRule(imgBangPage, imgBangPage.units[0]!.contentTo);
        const noTrailLinkPage = makePage("<p>https://example.com</p>");
        const noTrailLink = linkRule(
          noTrailLinkPage,
          noTrailLinkPage.units[0]!.contentTo,
          { from: noTrailLinkPage.units[0]!.contentFrom, to: noTrailLinkPage.units[0]!.contentTo },
          false
        );
        const outOfSpanLink = linkRule(autoPage, autoPage.units[0]!.contentTo, { from: 0, to: 1 });
        const slashNonEmpty = slashText(slPage, { empty: false, head: slPage.units[0]!.contentTo });
        const slashPlain = slashText(fmtP1, { empty: true, head: fmtP1.units[0]!.contentTo });
        const brBlankPage = makePage("<p>line1<br><br>- item</p>");
        const brBlankStep = blockRule(brBlankPage, brBlankPage.src.indexOf("item"));
        const headingLvlPage = makePage("<h2># t</h2>");
        const headingLvlStep = blockRule(headingLvlPage, headingLvlPage.units[0]!.contentFrom + 2);
        const liDupTodoPage = makePage('<ul><li style="list-style: none"><input type="checkbox"> [ ] x</li></ul>');
        const liDupTodoStep = blockRule(liDupTodoPage, liDupTodoPage.src.indexOf("x"));
        const punctLinkPage = makePage("<p>(https://example.com). </p>");
        const punctLink = linkRule(punctLinkPage, punctLinkPage.units[0]!.contentTo, {
          from: punctLinkPage.units[0]!.contentFrom,
          to: punctLinkPage.units[0]!.contentTo,
        });
        const extraMarkdownOk =
          Boolean(
            codeEnter &&
              applyStepChanges(codeEnterPage.src, codeEnter.changes) === '<pre><code class="language-js"><br></code></pre>' &&
              codeEnter.selection.anchor === 31
          ) &&
          Boolean(hrEnter && applyStepChanges(hrEnterPage.src, hrEnter.changes) === "<hr>\n<p><br></p>") &&
          Boolean(
            tblRowStep &&
              applyStepChanges(tblPage.src, tblRowStep.changes) ===
                "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr>\n<tr><td><br></td><td><br></td></tr></table>"
          ) &&
          Boolean(brStep && applyStepChanges(brPage.src, brStep.changes) === "<p>line1</p>\n<h2>head</h2>") &&
          Boolean(
            brBlankStep && applyStepChanges(brBlankPage.src, brBlankStep.changes) === "<p>line1<br><br></p>\n<ul>\n  <li>item</li>\n</ul>"
          ) &&
          Boolean(headingLvlStep && applyStepChanges(headingLvlPage.src, headingLvlStep.changes) === "<h1>t</h1>") &&
          Boolean(
            joinStep && applyStepChanges(joinPage.src, joinStep.changes) === "<ul>\n  <li>a</li>\n  <li>b</li>\n  <li>c</li>\n</ul>"
          ) &&
          Boolean(
            liTodoStep &&
              applyStepChanges(liTodoPage.src, liTodoStep.changes) ===
                '<ul><li style="list-style: none"><input type="checkbox" checked> done</li></ul>'
          ) &&
          liDupTodoStep === null &&
          Boolean(strikeStep && applyStepChanges(strikePage.src, strikeStep.changes) === "<p><s>no</s></p>") &&
          Boolean(bothStep && applyStepChanges(bothPage.src, bothStep.changes) === "<p><strong><em>both</em></strong></p>") &&
          inCodeStep === null &&
          imgBangStep === null &&
          Boolean(
            noTrailLink &&
              applyStepChanges(noTrailLinkPage.src, noTrailLink.changes) === '<p><a href="https://example.com">https://example.com</a></p>'
          ) &&
          Boolean(
            punctLink &&
              applyStepChanges(punctLinkPage.src, punctLink.changes) === '<p>(<a href="https://example.com">https://example.com</a>). </p>'
          ) &&
          outOfSpanLink === null &&
          slashNonEmpty === null &&
          slashPlain === null;

        // Extra format.ts coverage: toggleStyle off (whole, start, mid, end splitting nested), clearStyles on heading & partial, applyLink edit/self/text/unsafe/cross-para, toggleStoredStyle & typeWithStored.
        const nestedSrc = "<p><strong><em>aa bb cc</em></strong></p>";
        const nestedP = makePage(nestedSrc);
        const midFrom = nestedSrc.indexOf("bb");
        const midOff = toggleStyle(nestedP, midFrom, midFrom + 2, "strong");
        const startOff = toggleStyle(nestedP, nestedSrc.indexOf("aa"), nestedSrc.indexOf("aa") + 2, "strong");
        const endOff = toggleStyle(nestedP, nestedSrc.indexOf("cc"), nestedSrc.indexOf("cc") + 2, "strong");
        const wholeOff = toggleStyle(nestedP, nestedSrc.indexOf("aa"), nestedSrc.indexOf("cc") + 2, "strong");
        const preP = makePage("<pre>code</pre>");
        const preWhy = toggleStyle(preP, preP.units[0]!.contentFrom, preP.units[0]!.contentTo, "strong");
        const emptyWhy = toggleStyle(fmtP1, 3, 3, "strong");
        const h2P = makePage("<h2><b>bold</b> tail</h2>");
        const h2Cleared = clearStyles(h2P, h2P.units[0]!.contentFrom, h2P.units[0]!.contentTo);
        const partCleared = clearStyles(nestedP, midFrom, midFrom + 2);
        const linkTextPos = applyLinkOk.indexOf(h.word) + 1;
        const editLk = applyLink(lp, linkTextPos, linkTextPos, {
          url: "https://example.org",
          text: "New",
          self: true,
        });
        const unsafeLk = applyLink(fmtP1, fmtP1.units[0]!.contentFrom, fmtP1.units[0]!.contentTo, { url: "javascript:alert(1)" });
        const twoP = makePage("<p>one</p><p>two</p>");
        const crossLk = applyLink(twoP, twoP.units[0]!.contentFrom, twoP.units[1]!.contentTo, { url: "https://example.com" });
        const linkAtCaret = linkOf(lp, linkTextPos, linkTextPos);
        const storedOn = toggleStoredStyle(fmtP1, fmtP1.units[0]!.contentFrom + 2, "strong", null);
        const typedOn = "styles" in storedOn ? typeWithStored(fmtP1, fmtP1.units[0]!.contentFrom + 2, "Z", storedOn.styles) : null;
        const storedOff = toggleStoredStyle(nestedP, midFrom, "strong", null);
        const typedOff = "styles" in storedOff ? typeWithStored(nestedP, midFrom, "Q", storedOff.styles) : null;
        const extraFormatOk =
          hasStyle(nestedP, midFrom, midFrom + 2, "strong") &&
          "changes" in midOff &&
          applyStepChanges(nestedSrc, midOff.changes) === "<p><strong><em>aa </em></strong><em>bb</em><strong><em> cc</em></strong></p>" &&
          "changes" in startOff &&
          applyStepChanges(nestedSrc, startOff.changes) === "<p><em>aa</em><strong><em> bb cc</em></strong></p>" &&
          "changes" in endOff &&
          applyStepChanges(nestedSrc, endOff.changes) === "<p><strong><em>aa bb </em></strong><em>cc</em></p>" &&
          "changes" in wholeOff &&
          applyStepChanges(nestedSrc, wholeOff.changes) === "<p><em>aa bb cc</em></p>" &&
          "why" in preWhy &&
          "why" in emptyWhy &&
          "changes" in h2Cleared &&
          applyStepChanges(h2P.src, h2Cleared.changes) === "<p>bold tail</p>" &&
          "changes" in partCleared &&
          applyStepChanges(nestedSrc, partCleared.changes) === "<p><strong><em>aa </em></strong>bb<strong><em> cc</em></strong></p>" &&
          "changes" in editLk &&
          applyStepChanges(applyLinkOk, editLk.changes) === '<p><a href="https://example.org" target="_self">New</a></p>' &&
          "why" in unsafeLk &&
          "why" in crossLk &&
          linkAtCaret !== null &&
          linkAtCaret.el.tag === "a" &&
          linkAtCaret.el.from === 3 &&
          Boolean(typedOn && applyStepChanges(fmtSrc, typedOn.changes).includes("<strong>Z</strong>")) &&
          Boolean(
            typedOff &&
              applyStepChanges(nestedSrc, typedOff.changes) ===
                "<p><strong><em>aa </em></strong><em>Q</em><strong><em>bb cc</em></strong></p>"
          );

        observe("out", {
          evilSafeLink,
          evilInputBlocked,
          safeLinkOk,
          safeInputHref,
          mdAfter,
          mdMetaOk,
          autoLinkOk,
          slashCmd,
          slashTableHasCells,
          styleRoundtrip,
          applyLinkOk,
          unlinkOk,
          extraMarkdownOk,
          extraFormatOk,
        });
      },
    },
  ],
  check: (_h, trace, exp) => {
    const out = obsOf(trace, "out") as typeof exp;
    if (!out.evilInputBlocked || out.evilSafeLink) {
      return violation("markdown-safe-links-and-format", "xss", "accepted unsafe script/data/vbscript URL", {
        actual: { evilSafeLink: out.evilSafeLink, evilInputBlocked: out.evilInputBlocked },
        expected: { evilSafeLink: false, evilInputBlocked: true },
      });
    }
    return differs("markdown-safe-links-and-format", "out", out, exp, "markdown/format behavior diverged") ?? pass;
  },
  calibrations: [
    {
      name: "c0-xss-bypass-caught",
      law: "markdown-safe-links-and-format",
      difference: "unsafe script/data/vbscript URL",
      history: "c0-prefixed-javascript-blocked-and-bold-expanded",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), evilInputBlocked: false } } : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 2: Text API named edits (`templates/shared/text/api/edits.ts`)
// ===========================================================================

const TextEditScenarioSchema = Schema.Struct({
  at: Schema.Literals(["start", "end"]),
  text: Schema.Literals(["X", "now", "super"]),
  style: Schema.Literals(["strong", "em", "code"]),
  heading: Schema.Literals(["h2", "h3", "p"]),
});

type TextEditScenario = typeof TextEditScenarioSchema.Type;

function applyApi(html: string, edit: string, input: Record<string, unknown>): string {
  const res = textApi.apply(html, "index.html", edit, input);
  if ("refused" in res) return `REFUSED:${res.refused}`;
  return applyStepChanges(html, res.changes);
}

defineOracle({
  id: "page.text-edits",
  owns: ["templates/shared/text/api/edits.ts"],
  law: {
    id: "text-api-inline-and-block-edits",
    statement:
      "insert_text with at:'start'|'end' on an inline element selector (#b1) inserts inside that element's inner text so it keeps its styling; replace_text, style, clear_styles, link, set_block, split, indent, and insert_blocks produce valid edits and refuse ambiguous/missing targets.",
    authority: "templates/shared/text/api/edits.ts",
  },
  arbitrary: Arbitrary.schema(TextEditScenarioSchema),
  states: ["inline-insert-inside", "block-and-style-edited", "refusal-clean"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      {
        name: "inline-strong-start-and-end-insert",
        enters: ["inline-insert-inside", "block-and-style-edited", "refusal-clean"],
        build: (): TextEditScenario => ({ at: "start", text: "X", style: "em", heading: "h2" }),
      },
      {
        name: "inline-strong-end-insert",
        enters: ["inline-insert-inside", "block-and-style-edited", "refusal-clean"],
        build: (): TextEditScenario => ({ at: "end", text: "now", style: "strong", heading: "p" }),
      },
    ],
  },
  model: (h) => ({
    inlineAfter:
      h.at === "start" ? `<p>hi <strong id="b1">${h.text}bold</strong> end</p>` : `<p>hi <strong id="b1">bold${h.text}</strong> end</p>`,
    replaced: `<p id="p1">hello world</p>`,
    styled: `<p id="p1"><${h.style}>hello</${h.style}> there</p>`,
    cleared: `<p id="p1">hello there</p>`,
    blockChanged: `<${h.heading}>Title</${h.heading}>`,
    linked: `<p id="p1"><a href="https://example.com">hello</a> there</p>`,
    splitHasTwoParas: true,
    indentedNestedUl: true,
    insertedMarkdownBlock: true,
    refusedMissing: true,
    refusedUnknownEdit: true,
    extraEditsOk: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const inlineHtml = '<p>hi <strong id="b1">bold</strong> end</p>';
        const inlineAfter = applyApi(inlineHtml, "insert_text", { selector: "#b1", at: h.at, text: h.text });
        if (inlineAfter.includes(`<strong id="b1">${h.at === "start" ? h.text + "bold" : "bold" + h.text}</strong>`))
          observe("reach", "inline-insert-inside");

        const pHtml = '<p id="p1">hello there</p>';
        const replaced = applyApi(pHtml, "replace_text", { selector: "#p1", find: "there", text: "world" });
        const styled = applyApi(pHtml, "style", { selector: "#p1", find: "hello", style: h.style });
        const cleared = applyApi(styled, "clear_styles", { selector: "#p1", find: "hello" });
        const blockChanged = applyApi("<h1>Title</h1>", "set_block", { selector: "h1", to: h.heading });
        const linked = applyApi(pHtml, "link", { selector: "#p1", find: "hello", url: "https://example.com" });
        const splitOut = applyApi(pHtml, "split", { selector: "#p1", after: "hello" });
        const splitHasTwoParas = (splitOut.match(/<p\b/g)?.length ?? 0) === 2;
        const indentOut = applyApi("<ul>\n  <li>One</li>\n  <li>Two</li>\n</ul>", "indent", { selector: "li:nth-of-type(2)" });
        const indentedNestedUl = indentOut.includes("<ul>") && indentOut.indexOf("<ul>") !== indentOut.lastIndexOf("<ul>");
        const insOut = applyApi("<h1>Title</h1>", "insert_blocks", { selector: "h1", markdown: "Para.\n\n- item" });
        const insertedMarkdownBlock = insOut.includes("<p>Para.</p>") && insOut.includes("<li>item</li>");
        observe("reach", "block-and-style-edited");

        const refusedMissing = applyApi(pHtml, "replace_text", { selector: "#p1", find: "absent", text: "x" }).startsWith("REFUSED:");
        const refusedUnknownEdit = applyApi(pHtml, "nope", { selector: "#p1" }).startsWith("REFUSED:");
        if (refusedMissing && refusedUnknownEdit) observe("reach", "refusal-clean");

        // Extra edits.ts coverage: before/after placement, delete via empty replace_text, line_break split, style on:false & already-on noop, link same_tab/text/unlink/unsafe, outdent, insert_blocks before, duplicate/empty/bad-selector refusals.
        const insBefore = applyApi(pHtml, "insert_text", { selector: "#p1", before: "there", text: "my " });
        const insAfter = applyApi(pHtml, "insert_text", { selector: "#p1", after: "hello", text: "!" });
        const delText = applyApi(pHtml, "replace_text", { selector: "#p1", find: " there", text: "" });
        const brSplit = applyApi(pHtml, "split", { selector: "#p1", after: "hello", line_break: true });
        const styleNoop = textApi.apply(styled, "index.html", "style", { selector: "#p1", find: "hello", style: h.style, on: true });
        const styleOff = applyApi(styled, "style", { selector: "#p1", find: "hello", style: h.style, on: false });
        const linkSelf = applyApi(pHtml, "link", {
          selector: "#p1",
          find: "hello",
          url: "https://example.com",
          text: "Hi",
          same_tab: true,
        });
        const outdentOut = applyApi("<ul>\n  <li>One<ul><li>Two</li></ul></li>\n</ul>", "indent", {
          selector: "ul ul li",
          out: true,
        });
        const insSingleBlk = applyApi("<h1>Title</h1>", "insert_blocks", { selector: "h1", markdown: "Intro" });
        const ulBlk = applyApi('<p id="x">one</p>', "set_block", { selector: "#x", to: "ul" });
        const bqBlk = applyApi('<p id="x">one</p>', "set_block", { selector: "#x", to: "quote" });
        const unlinkApi = applyApi(linked, "link", { selector: "#p1", find: "hello", url: "" });
        const splitBefore = applyApi(pHtml, "split", { selector: "#p1", before: "there" });
        const badInputRefused = "refused" in textApi.apply(pHtml, "index.html", "insert_text", null);
        const extraEditsOk =
          insBefore === '<p id="p1">hello my there</p>' &&
          insAfter === '<p id="p1">hello! there</p>' &&
          delText === '<p id="p1">hello</p>' &&
          brSplit.includes("<br>") &&
          !("refused" in styleNoop) &&
          styleNoop.changes.length === 0 &&
          styleOff === pHtml &&
          linkSelf === '<p id="p1"><a href="https://example.com" target="_self">Hi</a> there</p>' &&
          unlinkApi === pHtml &&
          (splitBefore.match(/<p\b/g)?.length ?? 0) === 2 &&
          ulBlk === '<ul>\n  <li id="x">one</li>\n</ul>' &&
          bqBlk === '<blockquote>\n  <p id="x">one</p>\n</blockquote>' &&
          !outdentOut.startsWith("REFUSED:") &&
          insSingleBlk === "<h1>Title</h1>\n<p>Intro</p>" &&
          badInputRefused &&
          applyApi(pHtml, "insert_text", { selector: "", at: "start", text: "x" }).startsWith("REFUSED:") &&
          applyApi(pHtml, "insert_text", { selector: "#p1", at: "middle", text: "x" }).startsWith("REFUSED:") &&
          applyApi(pHtml, "insert_text", { selector: "#p1", text: "" }).startsWith("REFUSED:") &&
          applyApi("<p id='d'>a a</p>", "replace_text", { selector: "#d", find: "a", text: "b" }).startsWith("REFUSED:") &&
          applyApi(pHtml, "set_block", { selector: "#p1", to: "bogus" }).startsWith("REFUSED:") &&
          applyApi(pHtml, "style", { selector: "#p1", find: "hello", style: "bogus" }).startsWith("REFUSED:") &&
          applyApi(pHtml, "link", { selector: "#p1", find: "hello", url: "javascript:x" }).startsWith("REFUSED:") &&
          applyApi(pHtml, "insert_blocks", { selector: "#p1", markdown: "   " }).startsWith("REFUSED:");

        observe("out", {
          inlineAfter,
          replaced,
          styled,
          cleared,
          blockChanged,
          linked,
          splitHasTwoParas,
          indentedNestedUl,
          insertedMarkdownBlock,
          refusedMissing,
          refusedUnknownEdit,
          extraEditsOk,
        });
      },
    },
  ],
  check: (_h, trace, exp) => {
    const out = obsOf(trace, "out") as typeof exp;
    if (out.inlineAfter !== exp.inlineAfter) {
      return violation("text-api-inline-and-block-edits", "inlineAfter", "insert_text on inline selector placed text outside element", {
        actual: out.inlineAfter,
        expected: exp.inlineAfter,
      });
    }
    return differs("text-api-inline-and-block-edits", "out", out, exp, "textApi edit diverged") ?? pass;
  },
  calibrations: [
    {
      name: "inline-outside-insert-caught",
      law: "text-api-inline-and-block-edits",
      difference: "outside element",
      history: "inline-strong-start-and-end-insert",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as object), inlineAfter: '<p>hi X<strong id="b1">bold</strong> end</p>' } }
            : o
        ),
    },
  ],
  determinism: true,
});
