// Oracle for fast code syntax checking (JS, CSS, HTML structure + inline script/style/tags/comments):
//   - shared/syntax-check.ts

import { Arbitrary, Schema } from "effect";
import {
  checkCss,
  checkFile,
  checkHtml,
  checkJs,
  htmlCodeAndTagProblems,
  htmlStructureFaults,
  isCheckablePath,
} from "../../../shared/syntax-check.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const ExtCaseSchema = Schema.Struct({
  ext: Schema.Literals([".js", ".mjs", ".css", ".html", ".htm", ".JS", ".ts", ".json", ".md"]),
});
type ExtCase = typeof ExtCaseSchema.Type;

defineOracle({
  id: "shared.syntax-check",
  owns: ["shared/syntax-check.ts"],
  law: {
    id: "SHARED.SYNTAX_CHECK_JS_CSS_HTML",
    statement:
      "isCheckablePath matches .js/.mjs/.html/.htm/.css case-insensitively; checkJs validates module/script/auto JS with normalized SyntaxError messages; checkCss reports sure CSS syntax errors up to 10 while accepting modern nesting, custom properties, strings, escapes, and url(); checkHtml reports sorted structural faults, unclosed tags/comments, stray closes, and inline script/style errors with offset line/column.",
    authority: "shared/syntax-check.ts",
  },
  arbitrary: Arbitrary.schema(ExtCaseSchema),
  histories: {
    fixedSeeds: [0],
    runs: 10,
    fixed: [
      { name: "checkable-js", enters: ["checkable"], history: { ext: ".js" } },
      { name: "non-checkable-ts", enters: ["not-checkable"], history: { ext: ".ts" } },
    ],
  },
  states: ["checkable", "not-checkable"],
  reached(c: ExtCase) {
    return new Set([/\.(?:m?js|html?|css)$/i.test(c.ext) ? "checkable" : "not-checkable"]);
  },
  model(c: ExtCase) {
    return {
      checkable: /\.(?:m?js|html?|css)$/i.test(c.ext),
      js: {
        emptyOk: [],
        validModOk: [],
        validScriptWithOk: [],
        validAutoSloppyOk: [],
        modErrHasPrefix: true,
        eofErrMsg: "SyntaxError: Unexpected end of input",
        tokIdentErrHasWord: true,
        tokPunctErrHasChar: true,
        autoPicksImportModErr: true,
        autoPicksFurtherScrErr: true,
      },
      css: {
        validModernOk: [],
        untermComment: "CSS syntax error: unterminated comment",
        untermString: "CSS syntax error: unterminated string",
        unexpBraceOpen: "CSS syntax error: unexpected '{' without selector",
        unexpBraceClose: "CSS syntax error: unexpected '}'",
        unclosedParenInBrace: "CSS syntax error: unclosed '('",
        badUrlChar: "CSS syntax error: invalid character in unquoted url(...)",
        unclosedUrl: "CSS syntax error: unclosed url(...)",
        unexpRParen: "CSS syntax error: unexpected ')'",
        unexpRBracket: "CSS syntax error: unexpected ']'",
        declOutsideRule: "CSS syntax error: declaration outside a rule",
        textOutsideRuleEof: "CSS syntax error: unexpected text outside a rule",
        missingColon: "CSS syntax error: expected ':' in declaration",
        missingPropName: "CSS syntax error: missing property name before ':'",
        invalidPropName: true,
        invalidCustomProp: true,
        missingValue: "CSS syntax error: missing value for property 'color'",
        missingSemi: "CSS syntax error: missing ';' before declaration",
        unclosedAtEof: ["CSS syntax error: unclosed '['", "CSS syntax error: unclosed '{'"],
        maxCapTen: 10,
      },
      html: {
        validCleanOk: [],
        omittableAndLiOk: [],
        unclosedDiv: { line: 1, column: 1, message: "<div> is not closed", kind: "html", key: "open div" },
        looseTextTrunc: true,
        unclosedOpenTagAtEof: "HTML syntax error: unclosed <div> tag",
        inlineScriptLine1ColOffset: { line: 1, hasColOver8: true },
        inlineScriptMultiLine: 3,
        inlineModuleErrCount: 1,
        inlineJsonAndSrcSkipped: 0,
        inlineStyleLineOffset: 2,
        unclosedComment: "HTML syntax error: unclosed comment '<!--'",
        commentInsideScriptIgnored: 0,
        strayClose: { message: "HTML syntax error: unexpected closing tag </section>", key: "stray section" },
        strayInCommentAndBodyIgnored: 0,
        checkHtmlSorted: true,
      },
      dispatch: {
        mjsFail: 1,
        jsOk: 0,
        cssFail: 1,
        htmFail: 1,
        mdSkipped: 0,
      },
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive(c: ExtCase, observe) {
        const validCss = `/* ok */
@import "a.css";
@media (min-width: 600px) {
  .card[data-x="a\\"b\\\n\\
c"] {
    --empty: ;
    --multi: 1
      foo: bar;
    content: "\\20";
    background: url(a\\)b.png), url("c.png");
    width: calc(100% - 10px);
    &::before { color: red; }
  }
}`;
        const manyErrorsCss = Array.from({ length: 15 }, () => "}").join(" ");
        const jsEof = checkJs("const a =", "module");
        const jsIdent = checkJs("const x = 1 foo", "module");
        const jsPunct = checkJs("const x = )", "module");
        const jsAutoImp = checkJs("import x from 'a'; const =", "auto");
        const jsAutoScr = checkJs("with (o) { const = }", "auto");

        const structUnclosed = htmlStructureFaults("<div><p>hi");
        const structLoose = htmlStructureFaults(`<div>${"word ".repeat(10)}<p>b</p></div>`);
        const inlineS1 = htmlCodeAndTagProblems("<script>const =</script>");
        const inlineS2 = htmlCodeAndTagProblems("<script>\nconst a = 1;\nconst = 2;\n</script>");
        const inlineMod = htmlCodeAndTagProblems('<script type="module">const =</script>');
        const inlineSkip = htmlCodeAndTagProblems('<script type="application/json">{not js</script><script src="a.js">const =</script>');
        const inlineStyle = htmlCodeAndTagProblems("<style>\na { color: ; }\n</style>");
        const unclosedComm = htmlCodeAndTagProblems("<p>ok</p><!-- open");
        const commInScript = htmlCodeAndTagProblems("<script>const s = '<!--';</script>");
        const stray = htmlCodeAndTagProblems("<p>ok</p></section>");
        const strayIgn = htmlCodeAndTagProblems("<!-- </p> --></body></html>");
        const combined = checkHtml("<div>hi<p>a</p></section>\n<script>const =</script>");
        const sortedOk = combined.every(
          (p, idx) =>
            idx === 0 ||
            combined[idx - 1].line < p.line ||
            (combined[idx - 1].line === p.line && (combined[idx - 1].column ?? 0) <= (p.column ?? 0))
        );

        observe("syntax", {
          checkable: isCheckablePath(`file${c.ext}`),
          js: {
            emptyOk: checkJs("   \n\t "),
            validModOk: checkJs("import x from './a.js'; export const y = x;", "module"),
            validScriptWithOk: checkJs("with (obj) { x = 1; }", "script"),
            validAutoSloppyOk: checkJs("with (obj) { x = 1; }", "auto"),
            modErrHasPrefix: (checkJs("export default", "module")[0]?.message ?? "").startsWith("SyntaxError:"),
            eofErrMsg: jsEof[0]?.message ?? "",
            tokIdentErrHasWord: (jsIdent[0]?.message ?? "").includes("'foo'"),
            tokPunctErrHasChar: (jsPunct[0]?.message ?? "").includes("')'"),
            autoPicksImportModErr: jsAutoImp.length === 1 && jsAutoImp[0].kind === "js",
            autoPicksFurtherScrErr: jsAutoScr.length === 1 && jsAutoScr[0].kind === "js",
          },
          css: {
            validModernOk: checkCss(validCss),
            untermComment: checkCss("/* oops")[0]?.message ?? "",
            untermString: checkCss('a { content: "hi\n; }')[0]?.message ?? "",
            unexpBraceOpen: checkCss("{ color: red; }")[0]?.message ?? "",
            unexpBraceClose: checkCss("}")[0]?.message ?? "",
            unclosedParenInBrace: checkCss("a { width: calc(10px; }")[0]?.message ?? "",
            badUrlChar: checkCss('a { bg: url(a"b); }')[0]?.message ?? "",
            unclosedUrl: checkCss("a { bg: url(abc")[0]?.message ?? "",
            unexpRParen: checkCss("a { width: 10px); }")[0]?.message ?? "",
            unexpRBracket: checkCss("a { width: 10px]; }")[0]?.message ?? "",
            declOutsideRule: checkCss("color: red;")[0]?.message ?? "",
            textOutsideRuleEof: checkCss("stray")[0]?.message ?? "",
            missingColon: checkCss("a { foo; }")[0]?.message ?? "",
            missingPropName: checkCss("a { : red; }")[0]?.message ?? "",
            invalidPropName: (checkCss("a { 123bad: red; }")[0]?.message ?? "").includes("invalid property name"),
            invalidCustomProp: (checkCss("a { --: 1; }")[0]?.message ?? "").includes("invalid property name"),
            missingValue: checkCss("a { color: ; }")[0]?.message ?? "",
            missingSemi: checkCss("a { color: red\n  margin: 0; }")[0]?.message ?? "",
            unclosedAtEof: checkCss("a { [x").map((e) => e.message),
            maxCapTen: checkCss(manyErrorsCss).length,
          },
          html: {
            validCleanOk: checkHtml("<!doctype html><html><head><title>ok</title></head><body><p>hi</p></body></html>"),
            omittableAndLiOk: htmlStructureFaults("<ul><li>intro<ul><li>sub</li></ul></li></ul><p>a<img src='a.png'>"),
            unclosedDiv: structUnclosed[0],
            looseTextTrunc: (structLoose[0]?.message ?? "").includes("loose text") && (structLoose[0]?.message ?? "").includes("…"),
            unclosedOpenTagAtEof: htmlCodeAndTagProblems('<div class="x"')[0]?.message ?? "",
            inlineScriptLine1ColOffset: { line: inlineS1[0]?.line ?? 0, hasColOver8: (inlineS1[0]?.column ?? 0) > 8 },
            inlineScriptMultiLine: inlineS2[0]?.line ?? 0,
            inlineModuleErrCount: inlineMod.length,
            inlineJsonAndSrcSkipped: inlineSkip.length,
            inlineStyleLineOffset: inlineStyle[0]?.line ?? 0,
            unclosedComment: unclosedComm[0]?.message ?? "",
            commentInsideScriptIgnored: commInScript.length,
            strayClose: { message: stray[0]?.message ?? "", key: stray[0]?.key ?? "" },
            strayInCommentAndBodyIgnored: strayIgn.length,
            checkHtmlSorted: combined.length >= 3 && sortedOk,
          },
          dispatch: {
            mjsFail: checkFile("a.mjs", "with (o) {}").length,
            jsOk: checkFile("a.js", "with (o) {}").length,
            cssFail: checkFile("a.css", "}").length,
            htmFail: checkFile("a.htm", "<!-- open").length,
            mdSkipped: checkFile("readme.md", "<<<broken>>>").length,
          },
        });
      },
    },
  ],
  check(_c, trace, expected) {
    return differs("SHARED.SYNTAX_CHECK_JS_CSS_HTML", "syntax", obsOf(trace, "syntax"), expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-missed-css-missing-semi",
      law: "SHARED.SYNTAX_CHECK_JS_CSS_HTML",
      history: "checkable-js",
      corrupt(trace) {
        return trace.map((o) =>
          o.checkpoint === "syntax"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  css: {
                    ...((o.value as Record<string, unknown>).css as Record<string, unknown>),
                    missingSemi: "",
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
